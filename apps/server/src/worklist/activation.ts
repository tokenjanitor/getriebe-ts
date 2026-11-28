import type { BpmnNode } from "@getriebe/bpmn";
import type { WorkflowActivity } from "@getriebe/workflow";
import { Effect } from "effect";
import { getRole } from "../auth/roles.ts";
import { captureDataVersion, frozenInputs } from "../instances/data.ts";
import type { ProcessInstance } from "../instances/repository.ts";
import type { StoredModelVersion } from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { resolveRecipient } from "./recipient.ts";
import { ensureUserTask, getTask } from "./repository.ts";

export const prepareUserTask = Effect.fn("Worklist.prepareActivation")(
  function* (
    tx: StorageTransaction,
    process: ProcessInstance,
    version: StoredModelVersion,
    activity: WorkflowActivity,
  ) {
    const existing = yield* tx.get(
      "user-task-activations",
      `${process.id}:${activity.id}`,
    );
    if (existing !== undefined) {
      if (
        typeof existing !== "string" ||
        (yield* getTask(tx, existing)) === undefined
      )
        throw new TypeError("Invalid task for activation");
      return Effect.void;
    }
    const node = version.definition.nodes.find(
      (candidate): candidate is Extract<BpmnNode, { kind: "userTask" }> =>
        candidate.id === activity.nodeId && candidate.kind === "userTask",
    );
    if (node === undefined)
      throw new TypeError("User activity does not match its model version");
    const binding = version.roleBindings.find(
      (candidate) => candidate.bpmnResourceId === node.resourceId,
    );
    if (node.resourceId !== undefined && binding === undefined)
      throw new TypeError("User activity has no role binding");
    const role =
      binding === undefined ? undefined : yield* getRole(tx, binding.roleKey);
    if (binding !== undefined && role === undefined)
      throw new TypeError("Deployed role binding is unavailable");
    const inputs = frozenInputs(process.data, node.inputs);
    if (inputs === undefined)
      throw new TypeError("Activated user task lacks a required input");
    const recipient =
      node.recipientField === undefined
        ? undefined
        : yield* resolveRecipient(
            tx,
            process.data[node.recipientField],
            node.id,
          );
    return ensureUserTask(
      tx,
      {
        instanceId: process.id,
        modelId: process.modelId,
        versionId: version.id,
        activityId: activity.id,
        bpmnElementId: node.id,
        ...(activity.dueAt === undefined
          ? {}
          : { dueAt: new Date(activity.dueAt).toISOString() }),
        ...(role === undefined ? {} : { role }),
        outputs: node.outputs,
      },
      inputs,
      captureDataVersion(process, node.inputs, node.outputs),
      recipient,
    ).pipe(
      Effect.flatMap((task) => {
        if (activity.dueAt === undefined) return Effect.void;
        if (tx.timers === undefined)
          return Effect.die(
            new TypeError("Timed User Task requires a timer table"),
          );
        return tx.timers.insert({
          taskId: task.id,
          instanceId: process.id,
          activityId: activity.id,
          dueAt: activity.dueAt,
        });
      }),
    );
  },
);
