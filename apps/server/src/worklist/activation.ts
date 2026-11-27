import type { BpmnNode } from "@getriebe/bpmn";
import type { StorageTransaction } from "@getriebe/persistence";
import type { WorkflowActivity } from "@getriebe/workflow";
import { getRole } from "../auth/roles.ts";
import { captureDataVersion, frozenInputs } from "../instances/data.ts";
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
  const inputs = frozenInputs(process.data, node.inputs);
  if (inputs === undefined)
    throw new TypeError("Activated user task lacks a required input");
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
    inputs,
    captureDataVersion(process, node.inputs, node.outputs),
  );
}
