import type { ValueKind } from "@getriebe/process-values";
import {
  type WorkflowCallActivity,
  type WorkflowCallBinding,
  WorkflowDefinitionError,
  type WorkflowScope,
} from "./definition.js";

export function splitCalledElementId(id: string):
  | {
      readonly callId: string;
      readonly elementId: string;
    }
  | undefined {
  const header = /^#([1-9][0-9]*):/.exec(id);
  if (header === null) return undefined;
  const boundary = header[0].length + Number(header[1]);
  if (boundary >= id.length) return undefined;
  return {
    callId: id.slice(header[0].length, boundary),
    elementId: id.slice(boundary),
  };
}

export function qualifyCallScope(
  callId: string,
  scope: WorkflowScope,
): WorkflowScope {
  const qualify = (id: string) => `#${callId.length}:${callId}${id}`;
  return {
    ...scope,
    nodes: scope.nodes.map((node) => ({
      ...node,
      id: qualify(node.id),
      ...(node.defaultFlowId === undefined
        ? {}
        : { defaultFlowId: qualify(node.defaultFlowId) }),
      ...(node.kind === "boundaryTimer" || node.kind === "boundaryError"
        ? { attachedTo: qualify(node.attachedTo) }
        : {}),
      ...(node.kind === "subProcess"
        ? { scope: qualifyCallScope(callId, node.scope) }
        : {}),
    })),
    flows: scope.flows.map((flow) => ({
      ...flow,
      id: qualify(flow.id),
      source: qualify(flow.source),
      target: qualify(flow.target),
    })),
  };
}

type Fields = Readonly<Record<string, ValueKind>>;

export function validateCallBindings(
  call: WorkflowCallActivity,
  fields: Fields,
): void {
  function check(
    bindings: readonly WorkflowCallBinding[],
    sources: Fields,
    targets: Fields,
  ) {
    const assigned = new Set<string>();
    for (const { source, target, kind } of bindings) {
      if (
        !Object.hasOwn(sources, source) ||
        sources[source] !== kind ||
        !Object.hasOwn(targets, target) ||
        targets[target] !== kind ||
        assigned.has(target)
      ) {
        throw new WorkflowDefinitionError(
          "invalid-call-binding",
          `Call binding must connect declared fields of the same kind to a distinct target: ${source} to ${target}`,
          call.id,
        );
      }
      assigned.add(target);
    }
  }
  if (call.target.id.length === 0)
    throw new WorkflowDefinitionError(
      "invalid-id",
      "Expected a called workflow version ID",
      call.id,
    );
  check(call.inputs, fields, call.target.fields ?? {});
  check(call.outputs, call.target.fields ?? {}, fields);
}
