import { findBpmnNode } from "@getriebe/bpmn";
import { decodeProcessValue } from "@getriebe/process-values";
import {
  splitCalledElementId,
  type WorkflowActivity,
  type WorkflowInstance,
} from "@getriebe/workflow";
import { Effect } from "effect";
import { getRole } from "../auth/roles.ts";
import {
  activityData,
  captureDataVersion,
  frozenInputs,
  subProcessPath,
} from "../instances/data.ts";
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
    instance: WorkflowInstance,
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
    const node = findBpmnNode(
      version.definition,
      splitCalledElementId(activity.nodeId)?.elementId ?? activity.nodeId,
    );
    if (node?.kind !== "userTask")
      throw new TypeError("User activity does not match its model version");
    const multiInstance = node.multiInstance;
    const member = activity.multiInstance;
    if ((multiInstance === undefined) !== (member === undefined))
      throw new TypeError(
        "User activity does not match its model's Multi-Instance declaration",
      );
    const resourceId = member?.resourceId ?? node.resourceId;
    const binding = version.roleBindings.find(
      (candidate) => candidate.bpmnResourceId === resourceId,
    );
    if (resourceId !== undefined && binding === undefined)
      throw new TypeError("User activity has no role binding");
    const role =
      binding === undefined ? undefined : yield* getRole(tx, binding.roleKey);
    if (binding !== undefined && role === undefined)
      throw new TypeError("Deployed role binding is unavailable");
    const sharedInputs = node.inputs.filter(
      ({ name }) => name !== multiInstance?.inputCollection.name,
    );
    const data = activityData(process, instance, activity.scopeExecutionId);
    const scopePath = subProcessPath(instance, activity.scopeExecutionId);
    const roundData = activity.roundInputs ?? data;
    const inputs = frozenInputs(roundData, sharedInputs);
    if (inputs === undefined)
      throw new TypeError("Activated user task lacks a required input");
    const recipient =
      node.recipientField === undefined
        ? undefined
        : yield* resolveRecipient(tx, data[node.recipientField], node.id);
    const dueAt = instance.effectiveDueAt(activity);
    return ensureUserTask(
      tx,
      {
        instanceId: process.id,
        modelId: version.modelId,
        versionId: version.id,
        activityId: activity.id,
        bpmnElementId: node.id,
        ...(scopePath === undefined ? {} : { scopePath }),
        ...(dueAt === undefined
          ? {}
          : { dueAt: new Date(dueAt).toISOString() }),
        ...(role === undefined ? {} : { role }),
        ...(member === undefined
          ? {}
          : {
              multiInstance: {
                roundId: member.roundId,
                index: member.index,
                item: member.item,
              },
            }),
        ...(multiInstance === undefined
          ? {}
          : {
              roundInput: decodeProcessValue(
                "string-list",
                roundData[multiInstance.inputCollection.source],
              ).value,
            }),
        outputs:
          multiInstance === undefined
            ? node.outputs
            : [
                {
                  name: multiInstance.outputItem,
                  kind: "boolean",
                  target: multiInstance.outputCollection.target,
                },
              ],
      },
      multiInstance !== undefined && member !== undefined
        ? { ...inputs, [multiInstance.inputItem]: member.item }
        : inputs,
      captureDataVersion(process, node.inputs, node.outputs, scopePath),
      recipient,
    ).pipe(
      Effect.flatMap((task) => {
        const timerDueAt = activity.dueAt ?? activity.reminderAt;
        if (timerDueAt === undefined) return Effect.void;
        if (tx.timers === undefined)
          return Effect.die(
            new TypeError("Timed User Task requires a timer table"),
          );
        return tx.timers.insert({
          taskId: task.id,
          instanceId: process.id,
          activityId: activity.id,
          dueAt: timerDueAt,
        });
      }),
    );
  },
);
