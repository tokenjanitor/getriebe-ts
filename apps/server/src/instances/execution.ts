import { randomUUID } from "node:crypto";
import type { BpmnScope } from "@getriebe/bpmn";
import {
  decodeProcessData,
  type EncodedProcessValue,
  encodeProcessValue,
  type ProcessData,
  ValueError,
} from "@getriebe/process-values";
import {
  Workflow,
  type WorkflowFailure,
  type WorkflowNode,
  type WorkflowScope,
  WorkflowTimeError,
} from "@getriebe/workflow";
import { Clock, Data, Effect } from "effect";
import { type StoredModelVersion, startFields } from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { openServiceTask } from "../services/repository.ts";
import { prepareUserTask } from "../worklist/activation.ts";
import type {
  InstanceData,
  InstanceIssue,
  ProcessInstance,
} from "./repository.ts";

function compileScope(scope: BpmnScope): WorkflowScope {
  const nodes = scope.nodes.map((node): WorkflowNode => {
    if (node.kind === "subProcess")
      return { id: node.id, kind: node.kind, scope: compileScope(node.scope) };
    if (node.kind === "userTask" || node.kind === "serviceTask") {
      return {
        id: node.id,
        kind: node.kind,
        requiredInputs: node.inputs.map(({ source }) => source),
        ...(node.loop === undefined ? {} : { loop: node.loop }),
        ...(node.kind === "userTask" && node.multiInstance !== undefined
          ? {
              multiInstance: {
                inputField: node.multiInstance.inputCollection.source,
                outputField: node.multiInstance.outputCollection.target,
                roleByItem: node.multiInstance.roleByItem,
              },
            }
          : {}),
      };
    }
    return node;
  });
  return { nodes, flows: scope.flows };
}

export function compileVersion(version: StoredModelVersion): Workflow {
  const { id, definition } = version;
  return new Workflow({
    ...compileScope(definition),
    id,
    fields: definition.fields,
  });
}

export class InvalidStartData extends Data.TaggedError("InvalidStartData")<{
  readonly reason?: string;
  readonly elementId?: string;
}> {}

export class DeadlineOutOfRange extends Data.TaggedError(
  "DeadlineOutOfRange",
) {}

function dataFor(version: StoredModelVersion, values: unknown): ProcessData {
  try {
    return decodeProcessData(startFields(version), values);
  } catch (error) {
    if (error instanceof ValueError) throw new InvalidStartData({});
    throw error;
  }
}

function canonicalData(data: ProcessData): InstanceData {
  const fields: [string, EncodedProcessValue][] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) fields.push([key, encodeProcessValue(value)]);
  }
  return Object.fromEntries(fields);
}

export function initializeInstance(
  version: StoredModelVersion,
  startedBy: string,
  startData: unknown,
  createdAt = new Date().toISOString(),
): ProcessInstance {
  const data = canonicalData(dataFor(version, startData));
  return {
    id: randomUUID(),
    modelId: version.modelId,
    versionId: version.id,
    startedBy,
    createdAt,
    updatedAt: createdAt,
    data,
    dataVersion: 0,
    issues: [],
    status: "active",
    workflowSnapshot: compileVersion(version).start().snapshot(),
  };
}

function executionIssue(
  failure: WorkflowFailure,
  lastOccurredAt: string,
): InstanceIssue {
  const type = `https://tokenjanitor.github.io/getriebe/problems/${failure.code}`;
  switch (failure.code) {
    case "deadlock":
      return { type, title: "Workflow is blocked", lastOccurredAt };
    case "firing-rejected":
      return {
        type,
        title: "Workflow transition was not applied",
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "no-matching-route":
      return {
        type,
        title: "No exclusive branch matched",
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "condition-error":
      return {
        type,
        title: "Condition evaluation failed",
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "invalid-multi-instance-input":
      return {
        type,
        title: "Invalid input for a parallel Multi-Instance User Task",
        detail: failure.message,
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
  }
}

export const driveInstance = Effect.fn("Instances.drive")(function* (
  tx: StorageTransaction,
  record: ProcessInstance,
  version: StoredModelVersion,
) {
  if (record.versionId !== version.id || record.modelId !== version.modelId) {
    throw new TypeError(
      "Stored process instance must use the model version that started it",
    );
  }

  const workflow = compileVersion(version);
  const data = decodeProcessData(version.definition.fields, record.data);
  const now = yield* Clock.currentTimeMillis;
  let instance = workflow.restore(record.workflowSnapshot);
  while (instance.status === "running") {
    const next = yield* Effect.try({
      try: () => workflow.advance(instance, data, { now }).instance,
      catch: (cause) => {
        if (cause instanceof WorkflowTimeError) return new DeadlineOutOfRange();
        throw cause;
      },
    });
    if (next === instance) break;
    instance = next;
  }
  const userTasks = new Map<
    string,
    Effect.Success<ReturnType<typeof prepareUserTask>>
  >();
  for (const activity of instance.activities) {
    if (activity.kind === "userTask") {
      const activate = yield* prepareUserTask(tx, record, version, activity);
      userTasks.set(activity.id, activate);
    }
  }
  for (const activity of instance.activities) {
    if (activity.kind === "userTask") {
      const activate = userTasks.get(activity.id);
      if (activate !== undefined) yield* activate;
    } else if (activity.kind === "serviceTask")
      yield* openServiceTask(tx, record, version, activity);
  }

  const updatedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  return {
    ...record,
    updatedAt,
    status: instance.status === "completed" ? "completed" : "active",
    workflowSnapshot: instance.snapshot(),
    issues:
      instance.failure === undefined
        ? []
        : [executionIssue(instance.failure, updatedAt)],
  } satisfies ProcessInstance;
});
