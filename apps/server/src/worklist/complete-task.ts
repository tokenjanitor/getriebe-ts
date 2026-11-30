import { findBpmnNode } from "@getriebe/bpmn";
import { ValueError } from "@getriebe/process-values";
import type { AssignmentError } from "@getriebe/resource";
import { Clock, Data, Effect, Schema } from "effect";
import type { Account, SessionActor } from "../auth/accounts.ts";
import { resolveActor } from "../auth/identity.ts";
import {
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "../instances/assignment-issues.ts";
import {
  activityData,
  applyResult,
  captureDataVersion,
  validateResult,
} from "../instances/data.ts";
import {
  driveInstance,
  loadModelExecution,
  withdrawUserTask,
} from "../instances/execution.ts";
import {
  completionConditionProblemTitle,
  completionConditionProblemType,
} from "../instances/issue-view.ts";
import { saveProcessInstance } from "../instances/repository.ts";
import {
  type StorageTransaction,
  Transactions,
} from "../persistence/transactions.ts";
import { RecipientResolutionError } from "./recipient.ts";
import { actorSnapshot, recordEvent, type UserTask } from "./repository.ts";
import { matchesRoundInputs } from "./round-inputs.ts";
import {
  AttemptNotCurrent,
  assertAssignment,
  executionContext,
  visibleTask,
} from "./service.ts";

export const TaskCompletionBody = Schema.Struct({
  attemptId: Schema.String.check(Schema.isMinLength(1)),
  result: Schema.Record(Schema.String, Schema.Unknown),
});

export class CompletionNotAllowed extends Data.TaggedError(
  "CompletionNotAllowed",
)<{ readonly reason: AssignmentError }> {}

export class InvalidTaskResult extends Data.TaggedError("InvalidTaskResult") {}

export class CompletionRejected extends Data.TaggedError(
  "CompletionRejected",
) {}

type Completion =
  | {
      readonly status: "accepted";
      readonly task: UserTask;
      readonly actor: Account;
    }
  | { readonly status: "data-conflict" | "completion-condition-error" }
  | { readonly status: "invalid-task-recipient" };

const completeInTransaction = Effect.fn("Worklist.completeInTransaction")(
  function* (
    tx: StorageTransaction,
    taskId: string,
    session: SessionActor | undefined,
    request: typeof TaskCompletionBody.Type,
  ) {
    const actor = yield* resolveActor(tx, session);
    const task = yield* visibleTask(tx, taskId, actor);
    yield* Effect.mapError(
      assertAssignment(task, actor, "complete"),
      (reason) => new CompletionNotAllowed({ reason }),
    );

    const attempt = task.attempts.find(({ state }) => state === "current");
    if (attempt === undefined)
      return yield* new AttemptNotCurrent({ reason: "missing" });
    if (attempt.id !== request.attemptId)
      return yield* new AttemptNotCurrent({ reason: "superseded" });

    const { instance, version, rootVersion } = yield* executionContext(
      tx,
      task,
    );
    const node = findBpmnNode(version.definition, task.bpmnElementId);
    if (node?.kind !== "userTask") return yield* new CompletionRejected();
    const multiInstance = node.multiInstance;
    const { workflow, findElement } = yield* loadModelExecution(
      tx,
      rootVersion,
    );
    const before = workflow.restore(instance.workflowSnapshot);
    const active = before.activities.find(({ id }) => id === task.activityId);
    if (!active || findElement(active.nodeId).version.id !== version.id)
      return yield* new CompletionRejected();
    const data = activityData(instance, before, active.scopeExecutionId);
    if (task.conflictedAttemptId === attempt.id)
      return { status: "data-conflict" } satisfies Completion;
    if (
      multiInstance === undefined
        ? attempt.datasetVersion !== undefined &&
          attempt.datasetVersion !==
            captureDataVersion(
              instance,
              node.inputs,
              node.outputs,
              task.scopePath,
            )
        : !matchesRoundInputs(node, task, attempt, data)
    ) {
      yield* recordEvent(
        tx,
        { ...task, conflictedAttemptId: attempt.id },
        {
          event: "data_conflict",
          origin: "user",
          actor: actorSnapshot(actor),
          attemptId: attempt.id,
        },
      );
      return { status: "data-conflict" } satisfies Completion;
    }

    const result = yield* Effect.try({
      try: () => validateResult(task.outputs, request.result),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        cause instanceof ValueError
          ? Effect.fail(new InvalidTaskResult())
          : Effect.die(cause),
      ),
    );
    let vote: boolean | undefined;
    if (multiInstance !== undefined) {
      const value = result[multiInstance.outputItem];
      if (typeof value !== "boolean") return yield* new InvalidTaskResult();
      vote = value;
    }
    const completed = workflow.completeActivity(before, task.activityId, vote);
    if (completed.completionConditionError !== undefined) {
      const at = new Date(yield* Clock.currentTimeMillis).toISOString();
      yield* saveProcessInstance(tx, {
        ...instance,
        updatedAt: at,
        issues: [
          ...instance.issues.filter(
            (issue) =>
              issue.type !== completionConditionProblemType ||
              issue.taskId !== task.id,
          ),
          {
            type: completionConditionProblemType,
            title: completionConditionProblemTitle,
            detail: completed.completionConditionError.message,
            bpmnElementId: node.id,
            taskId: task.id,
            lastOccurredAt: at,
          },
        ],
      });
      return { status: "completion-condition-error" } satisfies Completion;
    }
    let changed = {
      ...instance,
      workflowSnapshot: completed.instance.snapshot(),
    };
    if (multiInstance === undefined) {
      if (completed.executedNodeId !== active.nodeId)
        return yield* new CompletionRejected();
      changed = applyResult(
        instance,
        task.outputs,
        result,
        workflow,
        completed.instance,
        active.scopeExecutionId,
      );
    } else {
      if (completed.completedActivity?.id !== task.activityId)
        return yield* new CompletionRejected();
      const collection = multiInstance.outputCollection;
      const votes = completed.dataUpdates?.[collection.target];
      if (votes?.kind === "boolean-list")
        changed = applyResult(
          instance,
          [collection],
          {
            [collection.name]: votes.value,
          },
          workflow,
          completed.instance,
          active.scopeExecutionId,
        );
    }
    const progressed = yield* driveInstance(
      tx,
      {
        ...changed,
        issues: changed.issues.filter(
          (issue) =>
            issue.type !== completionConditionProblemType ||
            issue.taskId !== task.id,
        ),
      },
      rootVersion,
    ).pipe(
      Effect.catchIf(
        (error) => error instanceof RecipientResolutionError,
        (error) =>
          recordAssignmentIssue(
            tx,
            instance.id,
            { kind: "user-task", id: task.id },
            error.bpmnElementId,
          ).pipe(Effect.as(undefined)),
      ),
    );
    if (progressed === undefined)
      return { status: "invalid-task-recipient" } satisfies Completion;

    if (completed.multiInstanceCompletion !== undefined) {
      for (const sibling of completed.multiInstanceCompletion
        .withdrawnActivities)
        yield* withdrawUserTask(
          tx,
          instance.id,
          sibling,
          {
            reason: "completion_condition",
            triggerActivityId: active.id,
          },
          progressed.updatedAt,
        );
    }
    const updated = yield* recordEvent(
      tx,
      {
        ...task,
        state: "completed",
        attempts: task.attempts.map((previous) =>
          previous.id === attempt.id
            ? { ...previous, state: "completed", result }
            : previous,
        ),
      },
      {
        event: "completed",
        origin: "user",
        actor: actorSnapshot(actor),
        ...(completed.multiInstanceCompletion === undefined
          ? {}
          : { reason: "completion_condition" as const }),
        attemptId: attempt.id,
        result,
      },
    );
    yield* saveProcessInstance(tx, progressed);
    if (
      (active.dueAt !== undefined || active.reminderAt !== undefined) &&
      tx.timers !== undefined
    )
      yield* tx.timers.remove(instance.id, task.activityId);
    yield* clearAssignmentIssue(tx, instance.id, {
      kind: "user-task",
      id: task.id,
    });
    return { status: "accepted", task: updated, actor } satisfies Completion;
  },
);

export const completeTask = Effect.fn("Worklist.completeTask")(function* (
  taskId: string,
  session: SessionActor | undefined,
  request: typeof TaskCompletionBody.Type,
) {
  const transactions = yield* Transactions;
  return yield* transactions
    .run((tx) => completeInTransaction(tx, taskId, session, request))
    .pipe(
      // This transaction has no external effects and a known abort can be replayed.
      Effect.retry({
        times: 1,
        while: (error) => error._tag === "StorageConflict",
      }),
    );
});
