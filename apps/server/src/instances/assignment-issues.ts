import type { StorageTransaction } from "@getriebe/persistence";
import type { InstanceIssue } from "./repository.ts";

type Transition =
  | { readonly kind: "user-task"; readonly id: string }
  | { readonly kind: "service-task"; readonly id: string };

const namespace = "assignment-transition-issues";

function key(instanceId: string, transition: Transition): string {
  return `${instanceId}:${transition.kind}:${transition.id}`;
}

export async function recordAssignmentIssue(
  tx: StorageTransaction,
  instanceId: string,
  transition: Transition,
  bpmnElementId: string | undefined,
  attemptId?: string,
): Promise<void> {
  await tx.put(namespace, key(instanceId, transition), {
    instanceId,
    lastOccurredAt: new Date().toISOString(),
    type: "https://tokenjanitor.github.io/getriebe/problems/invalid-task-recipient",
    title:
      transition.kind === "service-task"
        ? "A task recipient could not be resolved; a service may have had an external effect"
        : "A task recipient could not be resolved",
    ...(bpmnElementId === undefined ? {} : { bpmnElementId }),
    ...(attemptId === undefined ? {} : { attemptId }),
    ...(transition.kind === "user-task"
      ? { taskId: transition.id }
      : { serviceExecutionId: transition.id }),
  });
}

export async function clearAssignmentIssue(
  tx: StorageTransaction,
  instanceId: string,
  transition: Transition,
): Promise<void> {
  await tx.delete(namespace, key(instanceId, transition));
}

export async function assignmentIssues(
  tx: StorageTransaction,
  instanceId: string,
): Promise<InstanceIssue[]> {
  const result: InstanceIssue[] = [];
  for (const { value } of await tx.list(namespace)) {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !("instanceId" in value) ||
      value.instanceId !== instanceId
    )
      continue;
    if (
      !("type" in value) ||
      typeof value.type !== "string" ||
      !("title" in value) ||
      typeof value.title !== "string"
    )
      throw new TypeError("Invalid stored assignment issue");
    result.push({
      type: value.type,
      title: value.title,
      ...("lastOccurredAt" in value && typeof value.lastOccurredAt === "string"
        ? { lastOccurredAt: value.lastOccurredAt }
        : {}),
      ...("attemptId" in value && typeof value.attemptId === "string"
        ? { attemptId: value.attemptId }
        : {}),
      ...("bpmnElementId" in value && typeof value.bpmnElementId === "string"
        ? { bpmnElementId: value.bpmnElementId }
        : {}),
      ...("taskId" in value && typeof value.taskId === "string"
        ? { taskId: value.taskId }
        : {}),
      ...("serviceExecutionId" in value &&
      typeof value.serviceExecutionId === "string"
        ? { serviceExecutionId: value.serviceExecutionId }
        : {}),
    });
  }
  return result;
}
