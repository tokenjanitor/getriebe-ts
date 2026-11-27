import { randomUUID } from "node:crypto";
import type { StorageTransaction } from "@getriebe/persistence";
import { ValueError } from "@getriebe/process-values";
import type { Account } from "../auth/accounts.ts";
import { HttpProblem } from "../http/problems.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import {
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "../instances/assignment-issues.ts";
import {
  applyResult,
  captureDataVersion,
  frozenInputs,
  validateResult,
} from "../instances/data.ts";
import { compileVersion, driveInstance } from "../instances/execution.ts";
import {
  getProcessInstance,
  saveProcessInstance,
} from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import { RecipientResolutionError } from "./recipient.ts";
import {
  actorSnapshot,
  recordEvent,
  type TaskAttempt,
  type UserTask,
} from "./repository.ts";

export async function canViewInstance(
  tx: StorageTransaction,
  id: string,
  actor: Account,
): Promise<boolean> {
  const instance = await getProcessInstance(tx, id);
  return (
    instance !== undefined &&
    (await canReadProcessInstance(tx, actor, instance))
  );
}

export interface TaskCompletionRequest {
  readonly attemptId: string;
  readonly result: unknown;
}

export type Completion =
  | { readonly status: "accepted"; readonly task: UserTask }
  | { readonly status: "data-conflict" }
  | { readonly status: "invalid-task-recipient" };

function currentAttempt(task: UserTask): TaskAttempt {
  const attempt = task.attempts.find(({ state }) => state === "current");
  if (attempt === undefined) {
    throw new HttpProblem(
      409,
      "task-attempt-not-current",
      "No current attempt",
    );
  }
  return attempt;
}

async function executionContext(tx: StorageTransaction, task: UserTask) {
  const instance = await getProcessInstance(tx, task.instanceId);
  const version = await getModelVersion(tx, task.versionId);
  if (
    instance === undefined ||
    version === undefined ||
    instance.versionId !== version.id
  ) {
    throw new TypeError("Task has no compatible workflow instance");
  }
  return { instance, version };
}

export async function completeUserTask(
  tx: StorageTransaction,
  task: UserTask,
  actor: Account,
  request: TaskCompletionRequest,
): Promise<Completion> {
  const attempt = currentAttempt(task);
  if (attempt.id !== request.attemptId) {
    throw new HttpProblem(
      409,
      "task-attempt-not-current",
      "Attempt is no longer current",
    );
  }
  const { instance, version } = await executionContext(tx, task);
  if (task.conflictedAttemptId === attempt.id)
    return { status: "data-conflict" };
  if (
    attempt.datasetVersion !== undefined &&
    attempt.datasetVersion !== instance.dataVersion
  ) {
    await recordEvent(
      tx,
      { ...task, conflictedAttemptId: attempt.id },
      {
        event: "data_conflict",
        origin: "user",
        actor: actorSnapshot(actor),
        attemptId: attempt.id,
      },
    );
    return { status: "data-conflict" };
  }

  let result: ReturnType<typeof validateResult>;
  try {
    result = validateResult(task.outputs, request.result);
  } catch (cause) {
    if (cause instanceof ValueError) {
      throw new HttpProblem(
        422,
        "invalid-data",
        "Task result does not match its schema",
      );
    }
    throw cause;
  }
  const workflow = compileVersion(version);
  const before = workflow.restore(instance.workflowSnapshot);
  const completed = workflow.completeActivity(before, task.activityId);
  if (completed.executedNodeId !== task.bpmnElementId) {
    throw new HttpProblem(
      409,
      "task-completion-rejected",
      "Workflow did not accept the activity result",
    );
  }
  const changed = applyResult(instance, task.outputs, result);
  let progressed: typeof instance;
  try {
    progressed = await driveInstance(
      tx,
      {
        ...changed,
        workflowSnapshot: completed.instance.snapshot(),
      },
      version,
    );
  } catch (error) {
    if (!(error instanceof RecipientResolutionError)) throw error;
    await recordAssignmentIssue(
      tx,
      instance.id,
      { kind: "user-task", id: task.id },
      error.bpmnElementId,
    );
    return { status: "invalid-task-recipient" };
  }
  const updated = await recordEvent(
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
  );
  await saveProcessInstance(tx, progressed);
  await clearAssignmentIssue(tx, instance.id, {
    kind: "user-task",
    id: task.id,
  });
  return { status: "accepted", task: updated };
}

export async function startTaskAttempt(
  tx: StorageTransaction,
  task: UserTask,
  actor: Account,
): Promise<TaskAttempt> {
  const previous = currentAttempt(task);
  if (task.conflictedAttemptId !== previous.id) {
    throw new HttpProblem(
      409,
      "task-attempt-unneeded",
      "The current attempt has no data conflict",
    );
  }
  const { instance, version } = await executionContext(tx, task);
  const node = version.definition.nodes.find(
    (candidate) => candidate.id === task.bpmnElementId,
  );
  if (node?.kind !== "userTask")
    throw new TypeError("Task does not refer to a User Task");
  const inputs = frozenInputs(instance.data, node.inputs);
  if (inputs === undefined) {
    throw new HttpProblem(
      409,
      "task-inputs-missing",
      "Current task inputs cannot be read",
    );
  }
  const datasetVersion = captureDataVersion(
    instance,
    node.inputs,
    node.outputs,
  );
  const attempt: TaskAttempt = {
    id: randomUUID(),
    taskId: task.id,
    versionId: version.id,
    inputs,
    state: "current",
    ...(datasetVersion === undefined ? {} : { datasetVersion }),
  };
  const { conflictedAttemptId: _old, ...cleared } = task;
  const attempts = task.attempts.map(
    (record): TaskAttempt =>
      record.id === previous.id ? { ...record, state: "superseded" } : record,
  );
  await recordEvent(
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
}
