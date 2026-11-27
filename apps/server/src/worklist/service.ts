import type { StorageTransaction } from "@getriebe/persistence";
import {
  decodeProcessData,
  encodeProcessValue,
  ValueError,
  type ValueKind,
} from "@getriebe/process-values";
import type { Account } from "../auth/accounts.ts";
import { HttpProblem } from "../http/problems.ts";
import type { TaskCompletionRequest } from "../http/worklist.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import { compileVersion, driveInstance } from "../instances/execution.ts";
import {
  getProcessInstance,
  saveProcessInstance,
} from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import { actorSnapshot, recordEvent, type UserTask } from "./repository.ts";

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

export async function completeUserTask(
  tx: StorageTransaction,
  task: UserTask,
  actor: Account,
  request: TaskCompletionRequest,
): Promise<UserTask> {
  const attempt = task.attempts.find(({ state }) => state === "current");
  if (attempt === undefined || attempt.id !== request.attemptId) {
    throw new HttpProblem(
      409,
      "task-attempt-not-current",
      "Attempt is no longer current",
    );
  }

  const fields = Object.fromEntries(
    task.outputs.map(({ name, kind }) => [name, kind]),
  ) satisfies Record<string, ValueKind>;
  const entries: [string, string | boolean][] = [];
  try {
    const validated = decodeProcessData(fields, request.result);
    for (const { name } of task.outputs) {
      const value = validated[name];
      if (value === undefined)
        throw new ValueError("invalid_value", "Result is incomplete");
      entries.push([name, encodeProcessValue(value)]);
    }
  } catch (cause) {
    if (cause instanceof ValueError)
      throw new HttpProblem(
        422,
        "invalid-data",
        "Task result does not match its schema",
      );
    throw cause;
  }
  const result = Object.fromEntries(entries);
  const instance = await getProcessInstance(tx, task.instanceId);
  const version = await getModelVersion(tx, task.versionId);
  if (
    instance === undefined ||
    version === undefined ||
    instance.versionId !== version.id
  ) {
    throw new TypeError("Task has no compatible workflow instance");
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
  const data = Object.fromEntries(Object.entries(instance.data));
  for (const { name, target } of task.outputs) {
    const value = result[name];
    if (value === undefined)
      throw new TypeError("Validated result is incomplete");
    Object.defineProperty(data, target, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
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
  await saveProcessInstance(
    tx,
    await driveInstance(
      tx,
      {
        ...instance,
        data,
        workflowSnapshot: completed.instance.snapshot(),
      },
      version,
    ),
  );
  return updated;
}
