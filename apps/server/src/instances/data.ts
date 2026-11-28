import type { BpmnDataInput, BpmnDataOutput } from "@getriebe/bpmn";
import {
  decodeProcessData,
  type EncodedProcessValue,
  encodeProcessValue,
  ValueError,
} from "@getriebe/process-values";
import type { InstanceData, ProcessInstance } from "./repository.ts";

export function captureDataVersion(
  instance: ProcessInstance,
  inputs: readonly BpmnDataInput[],
  outputs: readonly BpmnDataOutput[],
): number | undefined {
  return inputs.length > 0 || outputs.length > 0
    ? instance.dataVersion
    : undefined;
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
): ProcessInstance {
  if (ports.length === 0) return instance;
  const version = instance.dataVersion + 1;
  if (!Number.isSafeInteger(version))
    throw new ValueError("out_of_range", "Process data version is exhausted");
  const entries = new Map(Object.entries(instance.data));
  for (const { name, target } of ports) {
    const value = Object.hasOwn(result, name) ? result[name] : undefined;
    if (value === undefined)
      throw new ValueError("invalid_value", "Validated result is incomplete");
    entries.set(target, value);
  }
  return {
    ...instance,
    data: Object.fromEntries(entries),
    dataVersion: version,
  };
}
