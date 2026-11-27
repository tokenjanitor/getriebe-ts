import type { StorageTransaction } from "@getriebe/persistence";
import { ValueError } from "@getriebe/process-values";
import {
  AssignmentError,
  assertCanAct,
  seesWorkItem,
} from "@getriebe/resource";
import { Clock, Data, Effect, Schema } from "effect";
import {
  type Account,
  getActiveAccount,
  type SessionActor,
} from "../auth/accounts.ts";
import {
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "../instances/assignment-issues.ts";
import { applyResult, validateResult } from "../instances/data.ts";
import { compileVersion, driveInstance } from "../instances/execution.ts";
import { saveProcessInstance } from "../instances/repository.ts";
import { storageOperation, Transactions } from "../persistence/transactions.ts";
import { RecipientResolutionError } from "./recipient.ts";
import {
  actorSnapshot,
  getTask,
  recordEvent,
  taskActor,
  type UserTask,
} from "./repository.ts";
import { canViewInstance, executionContext } from "./service.ts";

export const TaskCompletionBody = Schema.Struct({
  attemptId: Schema.String.check(Schema.isMinLength(1)),
  result: Schema.Record(Schema.String, Schema.Unknown),
});

export class AuthenticationRequired extends Data.TaggedError(
  "AuthenticationRequired",
) {}

export class TaskNotFound extends Data.TaggedError("TaskNotFound") {}

export class CompletionNotAllowed extends Data.TaggedError(
  "CompletionNotAllowed",
)<{ readonly reason: AssignmentError }> {}

export class AttemptNotCurrent extends Data.TaggedError("AttemptNotCurrent")<{
  readonly reason: "missing" | "superseded";
}> {}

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
  | { readonly status: "data-conflict" }
  | { readonly status: "invalid-task-recipient" };

const completeInTransaction = Effect.fn("Worklist.completeInTransaction")(
  function* (
    tx: StorageTransaction,
    taskId: string,
    session: SessionActor | undefined,
    request: typeof TaskCompletionBody.Type,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (session === undefined || session.expiresAt <= now)
      return yield* new AuthenticationRequired();
    const actor = yield* storageOperation(() => getActiveAccount(tx, session));
    if (actor === undefined) return yield* new AuthenticationRequired();

    const task = yield* storageOperation(() => getTask(tx, taskId));
    const assignee = taskActor(actor);
    if (
      task === undefined ||
      (!seesWorkItem(task, assignee) &&
        !(yield* storageOperation(() =>
          canViewInstance(tx, task.instanceId, actor),
        )))
    )
      return yield* new TaskNotFound();

    yield* Effect.try({
      try: () => assertCanAct(task, assignee, "complete"),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        cause instanceof AssignmentError
          ? Effect.fail(new CompletionNotAllowed({ reason: cause }))
          : Effect.die(cause),
      ),
    );

    const attempt = task.attempts.find(({ state }) => state === "current");
    if (attempt === undefined)
      return yield* new AttemptNotCurrent({ reason: "missing" });
    if (attempt.id !== request.attemptId)
      return yield* new AttemptNotCurrent({ reason: "superseded" });

    const { instance, version } = yield* storageOperation(() =>
      executionContext(tx, task),
    );
    if (task.conflictedAttemptId === attempt.id)
      return { status: "data-conflict" } satisfies Completion;
    if (
      attempt.datasetVersion !== undefined &&
      attempt.datasetVersion !== instance.dataVersion
    ) {
      yield* storageOperation(() =>
        recordEvent(
          tx,
          { ...task, conflictedAttemptId: attempt.id },
          {
            event: "data_conflict",
            origin: "user",
            actor: actorSnapshot(actor),
            attemptId: attempt.id,
          },
        ),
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
    const workflow = compileVersion(version);
    const before = workflow.restore(instance.workflowSnapshot);
    const completed = workflow.completeActivity(before, task.activityId);
    if (completed.executedNodeId !== task.bpmnElementId)
      return yield* new CompletionRejected();

    const changed = applyResult(instance, task.outputs, result);
    const progressed = yield* storageOperation(
      () =>
        driveInstance(
          tx,
          {
            ...changed,
            workflowSnapshot: completed.instance.snapshot(),
          },
          version,
        ),
      (cause) =>
        cause instanceof RecipientResolutionError ? cause : undefined,
    ).pipe(
      Effect.catchIf(
        (error) => error instanceof RecipientResolutionError,
        (error) =>
          storageOperation(() =>
            recordAssignmentIssue(
              tx,
              instance.id,
              { kind: "user-task", id: task.id },
              error.bpmnElementId,
            ),
          ).pipe(Effect.as(undefined)),
      ),
    );
    if (progressed === undefined)
      return { status: "invalid-task-recipient" } satisfies Completion;

    const updated = yield* storageOperation(() =>
      recordEvent(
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
          attemptId: attempt.id,
          result,
        },
      ),
    );
    yield* storageOperation(() => saveProcessInstance(tx, progressed));
    yield* storageOperation(() =>
      clearAssignmentIssue(tx, instance.id, { kind: "user-task", id: task.id }),
    );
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
