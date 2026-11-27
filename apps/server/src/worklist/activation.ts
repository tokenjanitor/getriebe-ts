import type { BpmnNode } from "@getriebe/bpmn";
import type { StorageTransaction } from "@getriebe/persistence";
import type { WorkflowActivity } from "@getriebe/workflow";
import { getRole } from "../auth/roles.ts";
import type { ProcessInstance } from "../instances/repository.ts";
import type { StoredModelVersion } from "../models/versions.ts";
import { ensureUserTask } from "./repository.ts";

export async function openUserTask(
  tx: StorageTransaction,
  process: ProcessInstance,
  version: StoredModelVersion,
  activity: WorkflowActivity,
): Promise<void> {
  const node = version.definition.nodes.find(
    (candidate): candidate is Extract<BpmnNode, { kind: "userTask" }> =>
      candidate.id === activity.nodeId && candidate.kind === "userTask",
  );
  if (node === undefined)
    throw new TypeError("User activity does not match its model version");
  const binding = version.roleBindings.find(
    (candidate) => candidate.bpmnResourceId === node.resourceId,
  );
  if (binding === undefined)
    throw new TypeError("User activity has no role binding");
  const role = await getRole(tx, binding.roleKey);
  if (role === undefined)
    throw new TypeError("Deployed role binding is unavailable");
  const inputs = node.inputs.map(({ name, source }) => {
    const value = Object.hasOwn(process.data, source)
      ? process.data[source]
      : undefined;
    if (value === undefined)
      throw new TypeError("Activated user task lacks a required input");
    return [name, value] as const;
  });
  await ensureUserTask(
    tx,
    {
      instanceId: process.id,
      modelId: process.modelId,
      versionId: version.id,
      activityId: activity.id,
      bpmnElementId: node.id,
      role,
      outputs: node.outputs,
    },
    Object.fromEntries(inputs),
  );
}
