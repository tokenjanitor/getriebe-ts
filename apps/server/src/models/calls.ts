import {
  type BpmnCapability,
  type BpmnModel,
  type BpmnProcessPort,
  bpmnNodes,
  findBpmnNode,
} from "@getriebe/bpmn";
import { splitCalledElementId } from "@getriebe/workflow";
import { Effect } from "effect";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { matchesPorts } from "../services/handlers.ts";
import type { ModelValidationReport } from "./validation.ts";
import {
  type BoundModelCalls,
  getModelByIdentity,
  getModelVersion,
  listModelVersions,
  type ModelCallBinding,
  newestStartableVersion,
  type StoredModelVersion,
} from "./versions.ts";

const fieldsByName = (ports: readonly BpmnProcessPort[]) =>
  Object.fromEntries(ports.map(({ name, kind }) => [name, kind]));

export const bindModelCalls = Effect.fn("Models.bindCalls")(function* (
  tx: StorageTransaction,
  caller: BpmnModel,
  report: ModelValidationReport,
  availableCapabilities: ReadonlySet<BpmnCapability>,
) {
  const callBindings: ModelCallBinding[] = [];
  const diagnostics = [...report.diagnostics];
  const effectiveCapabilities = new Set(caller.requiredCapabilities);
  for (const node of bpmnNodes(caller)) {
    if (node.kind !== "callActivity") continue;
    const { target } = node;
    const model = yield* getModelByIdentity(tx, target);
    const version =
      model === undefined
        ? undefined
        : newestStartableVersion(
            yield* listModelVersions(tx, model),
            availableCapabilities,
          );
    if (version === undefined) {
      diagnostics.push({
        severity: "error",
        code:
          model === undefined
            ? "call-target-not-found"
            : "call-target-not-startable",
        message: `No startable target for {${target.targetNamespace}}${target.processId}`,
        elementId: node.id,
      });
      continue;
    }
    const ports = version.definition.processInterface;
    if (
      ports === undefined ||
      !matchesPorts(fieldsByName(ports.inputs), node.inputs) ||
      !matchesPorts(fieldsByName(ports.outputs), node.outputs)
    ) {
      diagnostics.push({
        severity: "error",
        code: "call-interface-mismatch",
        message: `Call ports must match the input and output names and types of target version ${version.versionNumber}`,
        elementId: node.id,
      });
      continue;
    }
    for (const capability of version.boundCalls?.effectiveCapabilities ??
      version.definition.requiredCapabilities)
      effectiveCapabilities.add(capability);
    callBindings.push({ callActivityId: node.id, targetVersionId: version.id });
  }
  const boundCalls: BoundModelCalls | undefined =
    callBindings.length === 0
      ? undefined
      : {
          callBindings,
          effectiveCapabilities: [...effectiveCapabilities].sort(),
        };
  return {
    validation: {
      ...report,
      diagnostics,
      deployable:
        report.deployable &&
        diagnostics.every(({ severity }) => severity !== "error"),
    },
    boundCalls,
  };
});

export function boundVersion(
  versions: ReadonlyMap<string, StoredModelVersion>,
  caller: StoredModelVersion,
  callActivityId: string,
): StoredModelVersion {
  const binding = caller.boundCalls?.callBindings.find(
    (entry) => entry.callActivityId === callActivityId,
  );
  const target =
    binding === undefined ? undefined : versions.get(binding.targetVersionId);
  if (target === undefined)
    throw new TypeError(
      `Missing bound target for Call Activity ${callActivityId}`,
    );
  return target;
}

export function executionElement(
  versions: ReadonlyMap<string, StoredModelVersion>,
  root: StoredModelVersion,
  nodeId: string,
): {
  readonly version: StoredModelVersion;
  readonly node: ReturnType<typeof findBpmnNode>;
} {
  const parts = splitCalledElementId(nodeId);
  const version =
    parts === undefined
      ? root
      : boundVersion(
          versions,
          executionElement(versions, root, parts.callId).version,
          splitCalledElementId(parts.callId)?.elementId ?? parts.callId,
        );
  return {
    version,
    node: findBpmnNode(version.definition, parts?.elementId ?? nodeId),
  };
}

export const loadBoundVersions = Effect.fn("Models.loadBoundVersions")(
  function* (tx: StorageTransaction, root: StoredModelVersion) {
    const versions = new Map([[root.id, root]]);
    const pending = [root];
    for (const version of pending) {
      for (const { targetVersionId } of version.boundCalls?.callBindings ??
        []) {
        if (versions.has(targetVersionId)) continue;
        const target = yield* getModelVersion(tx, targetVersionId);
        if (target === undefined)
          throw new TypeError("Bound target version is unavailable");
        versions.set(target.id, target);
        pending.push(target);
      }
    }
    return versions;
  },
);
