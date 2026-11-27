import type { BpmnCapability } from "@getriebe/bpmn";
import type { BehaviorLimits } from "@getriebe/model-check";
import type { StorageTransaction } from "@getriebe/persistence";
import type { Account } from "../auth/accounts.ts";
import type { ServiceContract } from "../services/handlers.ts";

export interface ModelRegistryOptions {
  readonly availableCapabilities?: ReadonlySet<BpmnCapability>;
  readonly serviceHandlerContracts?: ReadonlyMap<string, ServiceContract>;
  readonly behaviorLimits?: Partial<BehaviorLimits>;
  readonly authorizedVersionIds?: (
    tx: StorageTransaction,
    actor: Account,
  ) => Promise<ReadonlySet<string>>;
}

export interface ModelRegistryConfiguration extends ModelRegistryOptions {
  readonly availableCapabilities: ReadonlySet<BpmnCapability>;
  readonly serviceHandlerContracts: ReadonlyMap<string, ServiceContract>;
}

const capabilities = [
  "sequence",
  "xor",
  "and",
  "expressions",
  "typed-data",
  "graph-loop",
  "activity-loop",
  "user-task",
  "personal-assignment",
  "service-task",
] as const satisfies readonly BpmnCapability[];

export function configureModelRegistry(
  options: ModelRegistryOptions = {},
): ModelRegistryConfiguration {
  const availableCapabilities = new Set(
    options.availableCapabilities ?? capabilities,
  );
  const serviceHandlerContracts = new Map(options.serviceHandlerContracts);
  if (serviceHandlerContracts.size === 0)
    availableCapabilities.delete("service-task");
  return { ...options, availableCapabilities, serviceHandlerContracts };
}

export function capabilityReport(
  availableCapabilities: ReadonlySet<BpmnCapability>,
) {
  return {
    implementation: { name: "getriebe-ts", version: "0.0.0" },
    catalog: { id: "getriebe-bpmn-profile", version: "1" },
    features: capabilities.map((id) => ({
      id,
      status: availableCapabilities.has(id) ? "supported" : "unsupported",
    })),
  };
}
