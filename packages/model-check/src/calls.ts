import {
  type BpmnCallActivity,
  type BpmnModel,
  type BpmnNode,
  type BpmnScope,
  noneStartScope,
} from "@getriebe/bpmn";
import type { CheckStep } from "./compile.js";

export interface BehaviorCallTarget {
  readonly versionId: string;
  readonly model: BpmnModel;
}

export type ResolveBehaviorCall = (
  call: BpmnCallActivity,
  callerVersionId: string | undefined,
) => BehaviorCallTarget | undefined;

export function expandCalls(model: BpmnModel, resolve?: ResolveBehaviorCall) {
  const origins = new Map<string, { elementId: string; versionId: string }>();
  const versions = new Set<string>();
  let nextOccurrence = 0;
  let unresolved = false;

  function expand(
    scope: BpmnScope,
    path: readonly string[],
    qualify: (id: string) => string,
  ): BpmnScope {
    const nodes = scope.nodes.map((node): BpmnNode => {
      const id = qualify(node.id);
      if (node.kind === "callActivity") {
        const target = resolve?.(node, path.at(-1));
        if (target === undefined || path.includes(target.versionId)) {
          unresolved = true;
          return node;
        }
        versions.add(target.versionId);
        const occurrence = ++nextOccurrence;
        const targetScope = expand(
          noneStartScope(target.model),
          [...path, target.versionId],
          (elementId) => {
            const key = `#${occurrence}:${elementId}`;
            origins.set(key, { elementId, versionId: target.versionId });
            return key;
          },
        );
        return { kind: "subProcess", id, scope: targetScope };
      }
      if (node.kind === "subProcess")
        return { ...node, id, scope: expand(node.scope, path, qualify) };
      if (node.kind === "boundaryTimer" || node.kind === "boundaryError")
        return { ...node, id, attachedTo: qualify(node.attachedTo) };
      if (node.kind === "xor" && node.defaultFlowId !== undefined)
        return { ...node, id, defaultFlowId: qualify(node.defaultFlowId) };
      return { ...node, id };
    });
    return {
      ...scope,
      nodes,
      flows: scope.flows.map((flow) => ({
        ...flow,
        id: qualify(flow.id),
        source: qualify(flow.source),
        target: qualify(flow.target),
      })),
    };
  }

  const expanded = expand(model, [], (id) => id);
  function location(element?: string, scope?: string) {
    const elementOrigin =
      element === undefined ? undefined : origins.get(element);
    const scopeOrigin = scope === undefined ? undefined : origins.get(scope);
    return {
      ...(element === undefined
        ? {}
        : { elementId: elementOrigin?.elementId ?? element }),
      ...(scope === undefined
        ? {}
        : { scopeId: scopeOrigin?.elementId ?? scope }),
      ...(elementOrigin === undefined
        ? {}
        : { modelVersionId: elementOrigin.versionId }),
      ...(scopeOrigin === undefined
        ? {}
        : { scopeVersionId: scopeOrigin.versionId }),
    };
  }

  function publicStep(step: CheckStep): CheckStep {
    const { elementId, scopeId, flowId, handlerElementId, ...rest } = step;
    const handler =
      handlerElementId === undefined
        ? undefined
        : origins.get(handlerElementId);
    const publicLocation = location(elementId, scopeId);
    return {
      ...rest,
      ...publicLocation,
      elementId: publicLocation.elementId ?? elementId,
      ...(handlerElementId === undefined
        ? {}
        : {
            handlerElementId: handler?.elementId ?? handlerElementId,
            ...(handler === undefined
              ? {}
              : { handlerVersionId: handler.versionId }),
          }),
      ...(flowId === undefined
        ? {}
        : { flowId: origins.get(flowId)?.elementId ?? flowId }),
    };
  }
  return {
    model: { ...model, ...expanded },
    location,
    publicStep,
    unresolved,
    targetVersionIds: [...versions].sort(),
  };
}
