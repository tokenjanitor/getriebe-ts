import type { BpmnDataOutput } from "@getriebe/bpmn";
import { availableActions } from "@getriebe/resource";
import type { Account } from "../auth/accounts.ts";
import { type TaskAttempt, taskActor, type UserTask } from "./repository.ts";

function propertySchema(kind: BpmnDataOutput["kind"]) {
  if (kind === "long" || kind === "decimal")
    return { type: "string", "x-getriebe-type": kind };
  if (kind === "string-list" || kind === "boolean-list")
    return {
      type: "array",
      items: { type: kind === "string-list" ? "string" : "boolean" },
    };
  return { type: kind };
}

export function resultSchema(task: UserTask) {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: Object.fromEntries(
      task.outputs.map(({ name, kind }) => [name, propertySchema(kind)]),
    ),
    required: task.outputs.map(({ name }) => name),
    additionalProperties: false,
  };
}

export function taskSummary(task: UserTask, actor: Account) {
  const {
    id,
    instanceId,
    modelId,
    versionId,
    bpmnElementId,
    scopePath,
    state,
    assignee,
    createdAt,
    dueAt,
    multiInstance,
    role,
  } = task;
  const actions = availableActions(task, taskActor(actor)).map((action) =>
    action === "complete" && task.conflictedAttemptId !== undefined
      ? "start_attempt"
      : action,
  );
  return {
    id,
    instanceId,
    modelId,
    versionId,
    bpmnElementId,
    state,
    createdAt,
    ...(scopePath === undefined ? {} : { scopePath }),
    ...(dueAt === undefined ? {} : { dueAt }),
    ...(multiInstance === undefined ? {} : { multiInstance }),
    ...(role === undefined ? {} : { role }),
    ...(assignee === undefined ? {} : { assignee }),
    actions,
  };
}

export function attemptView(task: UserTask, attempt: TaskAttempt) {
  const { id, taskId, versionId, inputs, state, result } = attempt;
  return {
    id,
    taskId,
    versionId,
    inputs,
    state,
    resultSchema: resultSchema(task),
    ...(result === undefined ? {} : { result }),
  };
}

export function taskDetail(task: UserTask, actor: Account) {
  const current = task.attempts.find((a) => a.state === "current");
  const result = task.attempts.find((a) => a.state === "completed")?.result;
  return {
    ...taskSummary(task, actor),
    ...(current === undefined
      ? {}
      : { currentAttempt: attemptView(task, current) }),
    ...(result === undefined ? {} : { result }),
  };
}
