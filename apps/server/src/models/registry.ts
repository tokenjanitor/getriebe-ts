import type { BpmnCapability } from "@getriebe/bpmn";
import type { BehaviorLimits } from "@getriebe/model-check";
import type { ScriptEvaluator } from "@getriebe/workflow";
import { Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import type { MessageAdapter } from "../messages/adapter.ts";
import type {
  StorageFailure,
  StorageTransaction,
} from "../persistence/transactions.ts";
import type { ServiceConnector } from "../services/connectors.ts";
import type { ServiceContract } from "../services/handlers.ts";

export interface ModelRegistryOptions {
  readonly availableCapabilities?: ReadonlySet<BpmnCapability>;
  readonly serviceHandlerContracts?: ReadonlyMap<string, ServiceContract>;
  readonly behaviorLimits?: Partial<BehaviorLimits>;
  readonly authorizedVersionIds?: VersionVisibility;
}

type VersionVisibility = (
  tx: StorageTransaction,
  actor: Account,
) => Effect.Effect<ReadonlySet<string>, StorageFailure>;

export interface ModelRegistryConfiguration
  extends Omit<ModelRegistryOptions, "authorizedVersionIds"> {
  readonly authorizedVersionIds: VersionVisibility;
  readonly connectors: ReadonlyMap<string, ServiceConnector>;
  readonly messageAdapters: ReadonlyMap<string, MessageAdapter>;
  readonly availableCapabilities: ReadonlySet<BpmnCapability>;
  readonly serviceHandlerContracts: ReadonlyMap<string, ServiceContract>;
  readonly javascriptEvaluator?: ScriptEvaluator;
}

const defaultCapabilities: readonly BpmnCapability[] = [
  "sequence",
  "message-start",
  "xor",
  "and",
  "expressions",
  "typed-data",
  "user-task",
  "embedded-subprocess",
  "call-activity",
  "bpmn-error",
  "terminate-end",
  "business-rule-task",
  "script-task-expression",
  "parallel-multi-instance",
  "sequential-multi-instance",
  "multi-instance-fixed-role",
  "multi-instance-completion-condition",
  "personal-assignment",
  "graph-loop",
  "activity-loop",
];
export function configureModelRegistry(
  options: ModelRegistryOptions,
  builtInVisibility: VersionVisibility,
  supportsTimers = false,
  javascriptEvaluator?: ScriptEvaluator,
  messageAdapters: ReadonlyMap<string, MessageAdapter> = new Map(),
  connectors: ReadonlyMap<string, ServiceConnector> = new Map(),
): ModelRegistryConfiguration {
  const availableCapabilities = new Set(
    options.availableCapabilities ?? defaultCapabilities,
  );
  if (javascriptEvaluator === undefined)
    availableCapabilities.delete("script-task-javascript");
  else if (options.availableCapabilities === undefined)
    availableCapabilities.add("script-task-javascript");
  if (messageAdapters.size === 0)
    availableCapabilities.delete("correlated-messages");
  else if (options.availableCapabilities === undefined)
    availableCapabilities.add("correlated-messages");
  const serviceHandlerContracts = new Map(options.serviceHandlerContracts);
  for (const capability of [
    "boundary-timer",
    "non-interrupting-boundary-timer",
    "intermediate-timer",
    "subprocess-boundary-timer",
  ] as const) {
    if (!supportsTimers) availableCapabilities.delete(capability);
    else if (options.availableCapabilities === undefined)
      availableCapabilities.add(capability);
  }
  if (!supportsTimers || messageAdapters.size === 0)
    availableCapabilities.delete("message-or-timer");
  else if (options.availableCapabilities === undefined)
    availableCapabilities.add("message-or-timer");
  if (serviceHandlerContracts.size === 0 && connectors.size === 0)
    availableCapabilities.delete("service-task");
  else if (options.availableCapabilities === undefined)
    availableCapabilities.add("service-task");
  if (serviceHandlerContracts.size === 0 && connectors.size === 0)
    availableCapabilities.delete("service-operation");
  else if (options.availableCapabilities === undefined)
    availableCapabilities.add("service-operation");
  if (!connectors.has("http-rest@1"))
    availableCapabilities.delete("http-service-fault");
  else if (options.availableCapabilities === undefined)
    availableCapabilities.add("http-service-fault");
  const extraVisibility = options.authorizedVersionIds;
  const authorizedVersionIds: VersionVisibility = combineVisibility(
    builtInVisibility,
    extraVisibility,
  );
  return {
    ...options,
    availableCapabilities,
    serviceHandlerContracts,
    connectors,
    authorizedVersionIds,
    messageAdapters,
    ...(javascriptEvaluator !== undefined &&
    availableCapabilities.has("script-task-javascript")
      ? { javascriptEvaluator }
      : {}),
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
    const additional = yield* extra(tx, actor);
    return new Set([...versions, ...additional]);
  });
}
