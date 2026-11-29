import type { BpmnDataInput, BpmnDataOutput } from "@getriebe/bpmn";
import {
  decodeProcessData,
  decodeProcessValue,
  type EncodedProcessValue,
  encodeProcessValue,
  type ProcessData,
  ValueError,
} from "@getriebe/process-values";
import {
  splitCalledElementId,
  type Workflow,
  type WorkflowInstance,
  type WorkflowScopeExecution,
} from "@getriebe/workflow";
import type {
  InstanceData,
  ProcessInstance,
  SubProcessPath,
} from "./repository.ts";

export function canonicalData(data: ProcessData): InstanceData {
  const fields: [string, EncodedProcessValue][] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) fields.push([key, encodeProcessValue(value)]);
  }
  return Object.fromEntries(fields);
}

function lineage(
  instance: WorkflowInstance,
  scopeExecutionId: string | undefined,
): readonly WorkflowScopeExecution[] {
  const executions: WorkflowScopeExecution[] = [];
  let next = scopeExecutionId;
  while (next !== undefined) {
    const scope = instance.scopeExecutions.find(({ id }) => id === next);
    if (scope === undefined)
      throw new TypeError("Activity scope is unavailable");
    executions.push(scope);
    next = scope.parentId;
  }
  return executions;
}

export function activityData(
  process: ProcessInstance,
  instance: WorkflowInstance,
  scopeExecutionId: string | undefined,
): InstanceData {
  if (scopeExecutionId === undefined) return process.data;
  const scopes = lineage(instance, scopeExecutionId);
  const boundary = scopes.findIndex(
    ({ targetVersionId }) => targetVersionId !== undefined,
  );
  return Object.fromEntries([
    ...Object.entries(boundary === -1 ? process.data : {}),
    ...(boundary === -1 ? scopes : scopes.slice(0, boundary + 1)).flatMap(
      ({ data }) => Object.entries(canonicalData(data)),
    ),
  ]);
}

export function subProcessPath(
  instance: WorkflowInstance,
  scopeExecutionId: string | undefined,
): SubProcessPath | undefined {
  if (scopeExecutionId === undefined) return undefined;
  return lineage(instance, scopeExecutionId)
    .toReversed()
    .map(({ id, nodeId, targetVersionId }) => ({
      id,
      bpmnElementId: splitCalledElementId(nodeId)?.elementId ?? nodeId,
      ...(targetVersionId === undefined ? {} : { targetVersionId }),
    }));
}

const fieldVersionKey = (field: string, callId: string | undefined) =>
  callId === undefined ? field : `${callId}/${field}`;

export function captureDataVersion(
  instance: ProcessInstance,
  inputs: readonly BpmnDataInput[],
  outputs: readonly BpmnDataOutput[],
  path?: SubProcessPath,
): number | undefined {
  if (inputs.length === 0 && outputs.length === 0) return undefined;
  const { fieldVersions } = instance;
  if (fieldVersions === undefined) return instance.dataVersion;
  const fields = [
    ...inputs.map(({ source }) => source),
    ...outputs.map(({ target }) => target),
  ];
  const callId = path?.findLast(
    ({ targetVersionId }) => targetVersionId !== undefined,
  )?.id;
  return Math.max(
    ...fields.map((field) => {
      const key = fieldVersionKey(field, callId);
      return Object.hasOwn(fieldVersions, key) ? (fieldVersions[key] ?? 0) : 0;
    }),
  );
}

export function frozenInputs(
  data: InstanceData,
  ports: readonly BpmnDataInput[],
): InstanceData | undefined {
  const entries: [string, EncodedProcessValue][] = [];
  for (const { name, source } of ports) {
    const value = Object.hasOwn(data, source) ? data[source] : undefined;
    if (value === undefined) return undefined;
    entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

export function validateResult(
  ports: readonly BpmnDataOutput[],
  input: unknown,
): InstanceData {
  const fields = Object.fromEntries(
    ports.map(({ name, kind }) => [name, kind]),
  );
  const validated = decodeProcessData(fields, input);
  const entries: [string, EncodedProcessValue][] = [];
  for (const { name } of ports) {
    const value = Object.hasOwn(validated, name) ? validated[name] : undefined;
    if (value === undefined)
      throw new ValueError("invalid_value", "Result is incomplete");
    entries.push([name, encodeProcessValue(value)]);
  }
  return Object.fromEntries(entries);
}

export function applyResult(
  instance: ProcessInstance,
  ports: readonly BpmnDataOutput[],
  result: InstanceData,
  workflow: Workflow,
  after: WorkflowInstance,
  scopeExecutionId: string | undefined,
): ProcessInstance {
  if (ports.length === 0)
    return { ...instance, workflowSnapshot: after.snapshot() };
  const version = instance.dataVersion + 1;
  if (!Number.isSafeInteger(version))
    throw new ValueError("out_of_range", "Process data version is exhausted");
  const entries = new Map(Object.entries(instance.data));
  const fields =
    instance.fieldVersions === undefined
      ? undefined
      : new Map(Object.entries(instance.fieldVersions));
  const chain = lineage(after, scopeExecutionId);
  const boundary = chain.findIndex(
    ({ targetVersionId }) => targetVersionId !== undefined,
  );
  const scopes = boundary === -1 ? chain : chain.slice(0, boundary + 1);
  const callId = boundary === -1 ? undefined : chain[boundary]?.id;
  let progressed = after;
  for (const { name, target, kind } of ports) {
    const value = Object.hasOwn(result, name) ? result[name] : undefined;
    if (value === undefined)
      throw new ValueError("invalid_value", "Validated result is incomplete");
    const owner = scopes.find((scope) => Object.hasOwn(scope.fields, target));
    if (owner === undefined) {
      if (callId !== undefined)
        throw new TypeError("Called process result has no local field");
      entries.set(target, value);
    } else
      progressed = workflow.writeScopeData(progressed, owner.id, {
        [target]: decodeProcessValue(kind, value),
      });
    fields?.set(fieldVersionKey(target, callId), version);
  }
  return {
    ...instance,
    data: Object.fromEntries(entries),
    dataVersion: version,
    workflowSnapshot: progressed.snapshot(),
    ...(fields === undefined
      ? {}
      : { fieldVersions: Object.fromEntries(fields) }),
  };
}
