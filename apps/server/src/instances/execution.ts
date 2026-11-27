import { randomUUID } from "node:crypto";
import type { StorageTransaction } from "@getriebe/persistence";
import {
  decodeProcessData,
  encodeProcessValue,
  type ProcessData,
  ValueError,
} from "@getriebe/process-values";
import {
  Workflow,
  type WorkflowFailure,
  type WorkflowNode,
} from "@getriebe/workflow";
import { HttpProblem } from "../http/problems.ts";
import type { StoredModelVersion } from "../models/versions.ts";
import { openServiceTask } from "../services/repository.ts";
import { prepareUserTask } from "../worklist/activation.ts";
import type {
  InstanceData,
  InstanceIssue,
  ProcessInstance,
} from "./repository.ts";

export function compileVersion(version: StoredModelVersion): Workflow {
  const { id, definition } = version;
  const nodes = definition.nodes.map((node): WorkflowNode => {
    if (node.kind === "userTask" || node.kind === "serviceTask") {
      return {
        id: node.id,
        kind: node.kind,
        requiredInputs: node.inputs.map(({ source }) => source),
        ...(node.loop === undefined ? {} : { loop: node.loop }),
      };
    }
    return node;
  });
  return new Workflow({
    id,
    nodes,
    flows: definition.flows,
    fields: definition.fields,
  });
}

function dataFor(version: StoredModelVersion, values: unknown): ProcessData {
  try {
    return decodeProcessData(version.definition.fields, values);
  } catch (error) {
    if (error instanceof ValueError)
      throw new HttpProblem(
        422,
        "invalid-data",
        "Start data does not match the selected model version",
      );
    throw error;
  }
}

function canonicalData(data: ProcessData): InstanceData {
  const fields: [string, string | boolean][] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) fields.push([key, encodeProcessValue(value)]);
  }
  return Object.fromEntries(fields);
}

export function initializeInstance(
  version: StoredModelVersion,
  startedBy: string,
  startData: unknown,
): ProcessInstance {
  const data = canonicalData(dataFor(version, startData));
  const createdAt = new Date().toISOString();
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

function executionIssue(failure: WorkflowFailure): InstanceIssue {
  const type = `https://tokenjanitor.github.io/getriebe/problems/${failure.code}`;
  const lastOccurredAt = new Date().toISOString();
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
  }
}

export async function driveInstance(
  tx: StorageTransaction,
  record: ProcessInstance,
  version: StoredModelVersion,
): Promise<ProcessInstance> {
  if (record.versionId !== version.id || record.modelId !== version.modelId) {
    throw new TypeError(
      "Stored process instance must use the model version that started it",
    );
  }

  const workflow = compileVersion(version);
  const data = decodeProcessData(version.definition.fields, record.data);
  let instance = workflow.restore(record.workflowSnapshot);
  while (instance.status === "running") {
    const next = workflow.advance(instance, data).instance;
    if (next === instance) break;
    instance = next;
  }
  const userTasks = new Map<string, () => Promise<void>>();
  for (const activity of instance.activities) {
    if (activity.kind === "userTask")
      userTasks.set(
        activity.id,
        await prepareUserTask(tx, record, version, activity),
      );
  }
  for (const activity of instance.activities) {
    if (activity.kind === "userTask") await userTasks.get(activity.id)?.();
    else if (activity.kind === "serviceTask")
      await openServiceTask(tx, record, version, activity);
  }

  return {
    ...record,
    updatedAt: new Date().toISOString(),
    status: instance.status === "completed" ? "completed" : "active",
    workflowSnapshot: instance.snapshot(),
    issues:
      instance.failure === undefined ? [] : [executionIssue(instance.failure)],
  };
}
