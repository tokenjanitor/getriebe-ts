import { randomUUID } from "node:crypto";
import { findBpmnNode } from "@getriebe/bpmn";
import {
  AssignmentError,
  assertCanAct,
  seesWorkItem,
  type TaskAction,
} from "@getriebe/resource";
import { Data, Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import {
  activityData,
  captureDataVersion,
  frozenInputs,
} from "../instances/data.ts";
import { loadModelExecution } from "../instances/execution.ts";
import { getProcessInstance } from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import {
  actorSnapshot,
  getTask,
  recordEvent,
  type TaskAttempt,
  taskActor,
  type UserTask,
} from "./repository.ts";
import { matchesRoundInputs } from "./round-inputs.ts";

export class TaskNotFound extends Data.TaggedError("TaskNotFound") {}

export class AttemptNotCurrent extends Data.TaggedError("AttemptNotCurrent")<{
  readonly reason: "missing" | "superseded";
}> {}

export class TaskAttemptUnneeded extends Data.TaggedError(
  "TaskAttemptUnneeded",
) {}

export class TaskInputsMissing extends Data.TaggedError("TaskInputsMissing") {}
export class TaskInputsChanged extends Data.TaggedError("TaskInputsChanged") {}

export const visibleTask = Effect.fn("Worklist.visibleTask")(function* (
  tx: StorageTransaction,
  id: string,
  actor: Account,
) {
  const task = yield* getTask(tx, id);
  if (task === undefined) return yield* new TaskNotFound();
  if (seesWorkItem(task, taskActor(actor))) return task;
  const instance = yield* getProcessInstance(tx, task.instanceId);
  if (
    instance === undefined ||
    !(yield* canReadProcessInstance(tx, actor, instance))
  )
    return yield* new TaskNotFound();
  return task;
});

export function assertAssignment(
  task: UserTask,
  account: Account,
  action: TaskAction,
) {
  return Effect.try({
    try: () => assertCanAct(task, taskActor(account), action),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      cause instanceof AssignmentError ? Effect.fail(cause) : Effect.die(cause),
    ),
  );
}

export const changeTaskAssignment = Effect.fn("Worklist.changeAssignment")(
  function* (
    tx: StorageTransaction,
    task: UserTask,
    actor: Account,
    action: "claim" | "release",
  ) {
    yield* assertAssignment(task, actor, action);
    const person = actorSnapshot(actor);
    if (action === "claim")
      return yield* recordEvent(
        tx,
        { ...task, assignee: person },
        { origin: "user", actor: person, event: "claimed" },
      );
    const { assignee: _old, ...released } = task;
    return yield* recordEvent(tx, released, {
      origin: "user",
      actor: person,
      event: "released",
      reason: "manual",
    });
  },
);

export const executionContext = Effect.fn("Worklist.executionContext")(
  function* (tx: StorageTransaction, task: UserTask) {
    const instance = yield* getProcessInstance(tx, task.instanceId);
    const version = yield* getModelVersion(tx, task.versionId);
    const rootVersion =
      instance === undefined
        ? undefined
        : instance.versionId === version?.id
          ? version
          : yield* getModelVersion(tx, instance.versionId);
    if (
      instance === undefined ||
      version === undefined ||
      rootVersion === undefined
    )
      return yield* Effect.die(
        new TypeError("Task has no compatible workflow instance"),
      );
    return { instance, version, rootVersion };
  },
);

export const startTaskAttempt = Effect.fn("Worklist.startAttempt")(function* (
  tx: StorageTransaction,
  task: UserTask,
  actor: Account,
) {
  yield* assertAssignment(task, actor, "complete");
  const previous = task.attempts.find(({ state }) => state === "current");
  if (previous === undefined)
    return yield* new AttemptNotCurrent({ reason: "missing" });
  if (task.conflictedAttemptId !== previous.id)
    return yield* new TaskAttemptUnneeded();
  const { instance, version, rootVersion } = yield* executionContext(tx, task);
  const node = findBpmnNode(version.definition, task.bpmnElementId);
  if (node?.kind !== "userTask")
    return yield* Effect.die(
      new TypeError("Task does not refer to a User Task"),
    );
  const execution = yield* loadModelExecution(tx, rootVersion);
  const workflow = execution.workflow.restore(instance.workflowSnapshot);
  const active = workflow.activities.find(({ id }) => id === task.activityId);
  if (!active || execution.findElement(active.nodeId).version.id !== version.id)
    return yield* new TaskInputsMissing();
  const data = activityData(instance, workflow, active.scopeExecutionId);
  if (
    node.multiInstance !== undefined &&
    !matchesRoundInputs(node, task, previous, data)
  )
    return yield* new TaskInputsChanged();
  const inputs =
    node.multiInstance === undefined
      ? frozenInputs(data, node.inputs)
      : previous.inputs;
  if (inputs === undefined) return yield* new TaskInputsMissing();
  const datasetVersion = captureDataVersion(
    instance,
    node.inputs,
    node.outputs,
    task.scopePath,
  );
  const attempt: TaskAttempt = {
    id: randomUUID(),
    taskId: task.id,
    versionId: task.versionId,
    inputs,
    state: "current",
    ...(datasetVersion === undefined ? {} : { datasetVersion }),
  };
  const { conflictedAttemptId: _old, ...cleared } = task;
  const attempts = task.attempts.map(
    (record): TaskAttempt =>
      record.id === previous.id ? { ...record, state: "superseded" } : record,
  );
  yield* recordEvent(
    tx,
    { ...cleared, attempts: [...attempts, attempt] },
    {
      event: "attempt_started",
      origin: "user",
      actor: actorSnapshot(actor),
      attemptId: attempt.id,
    },
  );
  return attempt;
});
