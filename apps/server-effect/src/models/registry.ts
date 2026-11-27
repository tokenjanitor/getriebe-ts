import type { BpmnCapability } from "@getriebe/bpmn";
import type { BehaviorLimits } from "@getriebe/model-check";
import type { StorageTransaction } from "@getriebe/persistence";
import { Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import {
  type StorageFailure,
  storageOperation,
} from "../persistence/transactions.ts";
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

type VersionVisibility = (
  tx: StorageTransaction,
  actor: Account,
) => Effect.Effect<ReadonlySet<string>, StorageFailure>;

export interface ModelRegistryConfiguration
  extends Omit<ModelRegistryOptions, "authorizedVersionIds"> {
  readonly authorizedVersionIds: VersionVisibility;
  readonly availableCapabilities: ReadonlySet<BpmnCapability>;
  readonly serviceHandlerContracts: ReadonlyMap<string, ServiceContract>;
}

const defaultCapabilities: readonly BpmnCapability[] = [
  "sequence",
  "xor",
  "and",
  "expressions",
  "typed-data",
  "user-task",
  "personal-assignment",
  "graph-loop",
  "activity-loop",
];
export function configureModelRegistry(
  options: ModelRegistryOptions,
  builtInVisibility: VersionVisibility,
): ModelRegistryConfiguration {
  const availableCapabilities = new Set(
    options.availableCapabilities ?? defaultCapabilities,
  );
  const serviceHandlerContracts = new Map(options.serviceHandlerContracts);
  if (serviceHandlerContracts.size === 0) {
    availableCapabilities.delete("service-task");
  } else if (options.availableCapabilities === undefined) {
    availableCapabilities.add("service-task");
  }
  const extraVisibility = options.authorizedVersionIds;
  const authorizedVersionIds: VersionVisibility = combineVisibility(
    builtInVisibility,
    extraVisibility,
  );
  return {
    ...options,
    availableCapabilities,
    serviceHandlerContracts,
    authorizedVersionIds,
  };
}

function combineVisibility(
  builtIn: VersionVisibility,
  extra: ModelRegistryOptions["authorizedVersionIds"],
): VersionVisibility {
  if (extra === undefined) return builtIn;
  return Effect.fn("Models.visibleVersionIds")(function* (
    tx: StorageTransaction,
    actor: Account,
  ) {
    const versions = yield* builtIn(tx, actor);
    const additional = yield* storageOperation(() => extra(tx, actor));
    return new Set([...versions, ...additional]);
  });
}
