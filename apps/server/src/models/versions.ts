import { createHash, randomUUID } from "node:crypto";
import {
  type BpmnCapability,
  type BpmnModel,
  type BpmnProcessReference,
  bpmnNodes,
} from "@getriebe/bpmn";
import type { JsonValue } from "@getriebe/persistence";
import { Clock, Data, Effect } from "effect";
import { retainRoleReference } from "../auth/references.ts";
import { registerMessageContracts } from "../messages/registry.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import type { ModelRoleBinding, ModelValidationReport } from "./validation.ts";

export interface ModelCallBinding {
  readonly callActivityId: string;
  readonly targetVersionId: string;
}

export interface BoundModelCalls {
  readonly callBindings: readonly ModelCallBinding[];
  readonly effectiveCapabilities: readonly BpmnCapability[];
}

export interface StoredModel {
  readonly id: string;
  readonly bpmnIdentity: BpmnProcessReference;
  readonly versionIds: readonly string[];
}

export interface StoredModelVersion {
  readonly id: string;
  readonly modelId: string;
  readonly deploymentId: string;
  readonly versionNumber: number;
  readonly archived: boolean;
  readonly deployedAt: string;
  readonly validation: ModelValidationReport;
  readonly definition: BpmnModel;
  readonly roleBindings: readonly ModelRoleBinding[];
  readonly boundCalls?: BoundModelCalls;
}

export interface ModelActor {
  readonly id: string;
  readonly displayName: string;
}

export type ModelHistoryEvent = {
  readonly id: string;
  readonly event: "deployed" | "archived" | "reactivated";
  readonly versionId: string;
  readonly at: string;
} & (
  | {
      readonly origin: "user";
      readonly actor: ModelActor;
    }
  | { readonly origin: "system" }
);

function object(
  value: JsonValue | undefined,
): value is { readonly [key: string]: JsonValue } {
  return (
    value !== undefined &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function readModel(id: string, record: JsonValue): StoredModel {
  if (
    !object(record) ||
    typeof record.targetNamespace !== "string" ||
    typeof record.processId !== "string" ||
    !Array.isArray(record.versionIds) ||
    !record.versionIds.every((item): item is string => typeof item === "string")
  ) {
    throw new Error("Invalid stored model");
  }
  return {
    id,
    bpmnIdentity: {
      targetNamespace: record.targetNamespace,
      processId: record.processId,
    },
    versionIds: record.versionIds,
  };
}

function readVersion(id: string, record: JsonValue): StoredModelVersion {
  if (
    !object(record) ||
    record.format !== 1 ||
    typeof record.modelId !== "string" ||
    typeof record.deploymentId !== "string" ||
    typeof record.versionNumber !== "number" ||
    !Number.isSafeInteger(record.versionNumber) ||
    record.versionNumber < 1 ||
    typeof record.archived !== "boolean" ||
    typeof record.deployedAt !== "string" ||
    typeof record.definition !== "string" ||
    typeof record.validation !== "string" ||
    typeof record.roleBindings !== "string" ||
    (record.boundCalls !== undefined && typeof record.boundCalls !== "string")
  ) {
    throw new Error("Invalid stored model version");
  }
  // These versioned payloads originate in the importer and validator, never
  // from request JSON. Keep the accepted normalized model alongside its XML.
  const definition = JSON.parse(record.definition) as BpmnModel;
  const validation = JSON.parse(record.validation) as ModelValidationReport;
  const roleBindings = JSON.parse(
    record.roleBindings,
  ) as readonly ModelRoleBinding[];
  return {
    id,
    definition,
    validation,
    roleBindings,
    ...(record.boundCalls === undefined
      ? {}
      : { boundCalls: JSON.parse(record.boundCalls) as BoundModelCalls }),
    modelId: record.modelId,
    deploymentId: record.deploymentId,
    versionNumber: record.versionNumber,
    archived: record.archived,
    deployedAt: record.deployedAt,
  };
}

export const getModel = Effect.fn("Models.getModel")(function* (
  tx: StorageTransaction,
  id: string,
) {
  const record = yield* tx.get("models", id);
  return record === undefined ? undefined : readModel(id, record);
});

const identityKey = ({ targetNamespace, processId }: BpmnProcessReference) =>
  createHash("sha256")
    .update(JSON.stringify([targetNamespace, processId]))
    .digest("hex");

export const getModelByIdentity = Effect.fn("Models.getModelByIdentity")(
  function* (tx: StorageTransaction, identity: BpmnProcessReference) {
    const indexed = yield* tx.get("model-identities", identityKey(identity));
    if (indexed === undefined) return undefined;
    if (typeof indexed !== "string")
      throw new Error("Invalid model identity index");
    const model = yield* getModel(tx, indexed);
    if (
      !model ||
      model.bpmnIdentity.targetNamespace !== identity.targetNamespace ||
      model.bpmnIdentity.processId !== identity.processId
    )
      throw new Error("Model identity index mismatch");
    return model;
  },
);

export const listModels = Effect.fn("Models.listModels")(function* (
  tx: StorageTransaction,
) {
  return (yield* tx.list("models")).map(({ id, value }) =>
    readModel(id, value),
  );
});

export const getModelVersion = Effect.fn("Models.getModelVersion")(function* (
  tx: StorageTransaction,
  id: string,
) {
  const record = yield* tx.get("model-versions", id);
  return record === undefined ? undefined : readVersion(id, record);
});

export const listModelVersions = Effect.fn("Models.listModelVersions")(
  function* (tx: StorageTransaction, model: StoredModel) {
    const versions: StoredModelVersion[] = [];
    for (const id of model.versionIds) {
      const version = yield* getModelVersion(tx, id);
      if (!version || version.modelId !== model.id)
        throw new Error("Invalid model version index");
      versions.push(version);
    }
    return versions;
  },
);

export const getDeployment = Effect.fn("Models.getDeployment")(function* (
  tx: StorageTransaction,
  id: string,
) {
  const versionId = yield* tx.get("deployment-versions", id);
  if (versionId === undefined) return undefined;
  if (typeof versionId !== "string")
    throw new Error("Invalid deployment index");
  const version = yield* getModelVersion(tx, versionId);
  if (!version || version.deploymentId !== id)
    throw new Error("Invalid deployment version");
  return version;
});

export function hasVersionCapabilities(
  version: StoredModelVersion,
  availableCapabilities?: ReadonlySet<BpmnCapability>,
): boolean {
  return (
    availableCapabilities === undefined ||
    (
      version.boundCalls?.effectiveCapabilities ??
      version.definition.requiredCapabilities
    ).every((capability) => availableCapabilities.has(capability))
  );
}

export function newestStartableVersion(
  versions: readonly StoredModelVersion[],
  availableCapabilities?: ReadonlySet<BpmnCapability>,
): StoredModelVersion | undefined {
  return versions.findLast(
    (version) =>
      !version.archived &&
      hasVersionCapabilities(version, availableCapabilities),
  );
}

export function hasNoneStart(version: StoredModelVersion): boolean {
  return version.definition.nodes.some(({ kind }) => kind === "start");
}

export function newestManualStartableVersion(
  versions: readonly StoredModelVersion[],
  capabilities?: ReadonlySet<BpmnCapability>,
): StoredModelVersion | undefined {
  return newestStartableVersion(versions.filter(hasNoneStart), capabilities);
}

export class ModelNotFound extends Data.TaggedError("ModelNotFound") {}
export class ModelVersionNotFound extends Data.TaggedError(
  "ModelVersionNotFound",
) {}
export class ModelVersionArchived extends Data.TaggedError(
  "ModelVersionArchived",
) {}
export class ModelVersionNotStartable extends Data.TaggedError(
  "ModelVersionNotStartable",
) {}
export class NoStartableVersion extends Data.TaggedError(
  "NoStartableVersion",
) {}

export type ModelVersionFailure =
  | ModelNotFound
  | ModelVersionNotFound
  | ModelVersionArchived
  | ModelVersionNotStartable
  | NoStartableVersion;

export const selectStartableVersion = Effect.fn(
  "Models.selectStartableVersion",
)(function* (
  tx: StorageTransaction,
  modelId: string,
  requestedVersionId?: string,
  availableCapabilities?: ReadonlySet<BpmnCapability>,
) {
  const model = yield* getModel(tx, modelId);
  if (!model) return yield* new ModelNotFound();
  if (requestedVersionId !== undefined) {
    const version = yield* getModelVersion(tx, requestedVersionId);
    if (version?.modelId !== model.id) return yield* new ModelVersionNotFound();
    if (version.archived) return yield* new ModelVersionArchived();
    if (
      !hasNoneStart(version) ||
      !hasVersionCapabilities(version, availableCapabilities)
    )
      return yield* new ModelVersionNotStartable();
    return version;
  }
  const versions = yield* listModelVersions(tx, model);
  const version = newestManualStartableVersion(versions, availableCapabilities);
  if (!version) return yield* new NoStartableVersion();
  return version;
});

const saveVersion = Effect.fn("Models.saveVersion")(function* (
  tx: StorageTransaction,
  version: StoredModelVersion,
) {
  yield* tx.put("model-versions", version.id, {
    format: 1,
    modelId: version.modelId,
    deploymentId: version.deploymentId,
    versionNumber: version.versionNumber,
    deployedAt: version.deployedAt,
    archived: version.archived,
    definition: JSON.stringify(version.definition),
    validation: JSON.stringify(version.validation),
    roleBindings: JSON.stringify(version.roleBindings),
    ...(version.boundCalls === undefined
      ? {}
      : { boundCalls: JSON.stringify(version.boundCalls) }),
  });
});

const writeEvent = Effect.fn("Models.writeEvent")(function* (
  tx: StorageTransaction,
  modelId: string,
  versionId: string,
  event: ModelHistoryEvent["event"],
  at: string,
  actor?: ModelActor,
) {
  const id = randomUUID();
  const base = { event, versionId, at };
  if (actor === undefined) {
    yield* tx.put(`model-history:${modelId}`, id, {
      ...base,
      origin: "system",
    });
  } else {
    yield* tx.put(`model-history:${modelId}`, id, {
      ...base,
      origin: "user",
      actor: { id: actor.id, displayName: actor.displayName },
    });
  }
});

export const listModelHistory = Effect.fn("Models.listModelHistory")(function* (
  tx: StorageTransaction,
  modelId: string,
) {
  return (yield* tx.list(`model-history:${modelId}`)).map<ModelHistoryEvent>(
    ({ id, value }) => {
      if (
        !object(value) ||
        (value.event !== "deployed" &&
          value.event !== "archived" &&
          value.event !== "reactivated") ||
        typeof value.versionId !== "string" ||
        typeof value.at !== "string"
      )
        throw new Error("Invalid stored history event");
      const base: Pick<ModelHistoryEvent, "id" | "event" | "versionId" | "at"> =
        {
          id,
          event: value.event,
          versionId: value.versionId,
          at: value.at,
        };
      if (value.origin === "system") return { ...base, origin: "system" };
      if (
        value.origin !== "user" ||
        !object(value.actor) ||
        typeof value.actor.id !== "string" ||
        typeof value.actor.displayName !== "string"
      )
        throw new Error("Invalid stored history actor");
      return {
        ...base,
        origin: "user",
        actor: { id: value.actor.id, displayName: value.actor.displayName },
      };
    },
  );
});

export const recordDeployment = Effect.fn("Models.recordDeployment")(function* (
  tx: StorageTransaction,
  definition: BpmnModel,
  validation: ModelValidationReport,
  roleBindings: readonly ModelRoleBinding[],
  actor?: ModelActor,
  boundCalls?: BoundModelCalls,
) {
  if (!validation.deployable)
    throw new TypeError("Cannot record a rejected model");
  const { targetNamespace, processId } = definition;
  const current = yield* getModelByIdentity(tx, definition);
  if (
    definition.requiredCapabilities.includes("call-activity") &&
    boundCalls === undefined
  )
    throw new TypeError("Cannot record a model with unbound Call Activities");
  const modelId = current?.id ?? randomUUID();
  const versionIds = current?.versionIds ?? [];
  const versionNumber = versionIds.length + 1;
  const version: StoredModelVersion = {
    id: randomUUID(),
    modelId,
    deploymentId: randomUUID(),
    versionNumber,
    deployedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
    archived: false,
    definition,
    validation,
    roleBindings,
    ...(boundCalls === undefined ? {} : { boundCalls }),
  };
  yield* tx.put("models", modelId, {
    targetNamespace,
    processId,
    versionIds: [...versionIds, version.id],
  });
  if (current === undefined)
    yield* tx.put("model-identities", identityKey(definition), modelId);
  yield* registerMessageContracts(tx, definition);
  yield* saveVersion(tx, version);
  yield* tx.put("deployment-versions", version.deploymentId, version.id);
  for (const { roleKey } of roleBindings)
    yield* retainRoleReference(tx, roleKey);
  yield* writeEvent(
    tx,
    modelId,
    version.id,
    "deployed",
    version.deployedAt,
    actor,
  );
  return version;
});

export const setArchived = Effect.fn("Models.setArchived")(function* (
  tx: StorageTransaction,
  id: string,
  archived: boolean,
  actor: ModelActor,
) {
  const version = yield* getModelVersion(tx, id);
  if (!version) return yield* new ModelVersionNotFound();
  if (version.archived === archived) return;
  yield* saveVersion(tx, { ...version, archived });
  const at = new Date(yield* Clock.currentTimeMillis).toISOString();
  yield* writeEvent(
    tx,
    version.modelId,
    version.id,
    archived ? "archived" : "reactivated",
    at,
    actor,
  );
});

export function startFields(version: StoredModelVersion): BpmnModel["fields"] {
  const exclusiveOutputs = new Set(
    [...bpmnNodes(version.definition)].flatMap((node) =>
      node.kind === "userTask" && node.multiInstance !== undefined
        ? [node.multiInstance.outputCollection.target]
        : [],
    ),
  );
  return Object.fromEntries(
    Object.entries(version.definition.fields).filter(
      ([name]) => !exclusiveOutputs.has(name),
    ),
  );
}

export function startSchemaFor(version: StoredModelVersion) {
  const properties = Object.fromEntries(
    Object.entries(startFields(version)).map(([name, kind]) => [
      name,
      {
        "x-getriebe-type": kind,
        ...(kind === "string-list" || kind === "boolean-list"
          ? {
              type: "array",
              items: { type: kind === "string-list" ? "string" : "boolean" },
            }
          : { type: kind === "boolean" ? "boolean" : "string" }),
      },
    ]),
  );
  return {
    modelId: version.modelId,
    versionId: version.id,
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties,
      required: [] as readonly string[],
      additionalProperties: false,
    },
  };
}
