import {
  type BpmnCapability,
  type BpmnModel,
  type BpmnProcessPort,
  bpmnNodes,
  findBpmnNode,
} from "@getriebe/bpmn";
import {
  type BehaviorLimits,
  checkModelBehavior,
  deploymentDecision,
} from "@getriebe/model-check";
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
  newestManualStartableVersion,
  type StoredModelVersion,
} from "./versions.ts";

const fieldsByName = (ports: readonly BpmnProcessPort[]) =>
  Object.fromEntries(ports.map(({ name, kind }) => [name, kind]));

export const bindModelCalls = Effect.fn("Models.bindCalls")(function* (
  tx: StorageTransaction,
  caller: BpmnModel,
  report: ModelValidationReport,
  availableCapabilities: ReadonlySet<BpmnCapability>,
  behaviorLimits?: Partial<BehaviorLimits>,
) {
  const callBindings: ModelCallBinding[] = [];
  const directTargets = new Map<string, StoredModelVersion>();
  const diagnostics = [...report.diagnostics];
  const effectiveCapabilities = new Set(caller.requiredCapabilities);
  for (const node of bpmnNodes(caller)) {
    if (node.kind !== "callActivity") continue;
    const { target } = node;
    const model = yield* getModelByIdentity(tx, target);
    const version =
      model === undefined
        ? undefined
        : newestManualStartableVersion(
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
    directTargets.set(node.id, version);
  }
  const boundCalls: BoundModelCalls | undefined =
    callBindings.length === 0
      ? undefined
      : {
          callBindings,
          effectiveCapabilities: [...effectiveCapabilities].sort(),
        };
  let behavior: ReturnType<typeof checkModelBehavior> | undefined;
  if (
    boundCalls !== undefined &&
    diagnostics.every(({ severity }) => severity !== "error")
  ) {
    const versions = yield* loadBoundVersions(tx, [...directTargets.values()]);
    behavior = checkModelBehavior(
      caller,
      behaviorLimits,
      (call, callerVersionId) => {
        const owningVersion =
          callerVersionId === undefined
            ? undefined
            : versions.get(callerVersionId);
        const version =
          owningVersion === undefined
            ? directTargets.get(call.id)
            : boundVersion(versions, owningVersion, call.id);
        return version === undefined
          ? undefined
          : { versionId: version.id, model: version.definition };
      },
    );
    diagnostics.push(...deploymentDecision("valid", behavior).diagnostics);
  }
  return {
    validation: {
      ...report,
      ...(behavior === undefined
        ? {}
        : {
            behavioralChecks: behavior.behavioralChecks,
            ...(behavior.targetVersionIds === undefined
              ? {}
              : { behaviorTargetVersionIds: behavior.targetVersionIds }),
          }),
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
  function* (tx: StorageTransaction, roots: readonly StoredModelVersion[]) {
    const versions = new Map(roots.map((root) => [root.id, root]));
    const pending = [...versions.values()];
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
