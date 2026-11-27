import { randomUUID } from "node:crypto";
import type { StorageTransaction } from "@getriebe/persistence";
import type { Account } from "../auth/accounts.ts";
import { HttpProblem } from "../http/problems.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import { captureDataVersion, frozenInputs } from "../instances/data.ts";
import { getProcessInstance } from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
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

export async function executionContext(tx: StorageTransaction, task: UserTask) {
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
