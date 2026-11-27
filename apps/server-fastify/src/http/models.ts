import type { BpmnCapability } from "@getriebe/bpmn";
import type { BehaviorLimits } from "@getriebe/model-check";
import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Account } from "../auth/accounts.ts";
import {
  bindModelRoles,
  inspectModel,
  type ModelValidationReport,
} from "../models/validation.ts";
import {
  getDeployment,
  getModel,
  getModelVersion,
  hasVersionCapabilities,
  listModelHistory,
  listModels,
  listModelVersions,
  missingModel,
  missingVersion,
  newestStartableVersion,
  recordDeployment,
  type StoredModel,
  type StoredModelVersion,
  setArchived,
  startSchemaFor,
} from "../models/versions.ts";
import type { ServiceContract } from "../services/handlers.ts";
import { requireActor } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, problemDetails } from "./problems.ts";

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
const knownCapabilities: readonly BpmnCapability[] = [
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
];

export function configureModelRegistry(
  options: ModelRegistryOptions = {},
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
  return { ...options, availableCapabilities, serviceHandlerContracts };
}

interface ModelParams {
  modelId: string;
}
interface VersionParams {
  versionId: string;
}
interface DeploymentParams {
  deploymentId: string;
}
interface VersionQuery extends PageQuery {
  includeArchived?: string;
}

function canReadRegistry(account: Account): boolean {
  return (
    account.permissions.includes("admin") ||
    account.permissions.includes("model_manage")
  );
}

function assertModelManager(account: Account): void {
  if (!account.permissions.includes("model_manage"))
    throw new HttpProblem(403, "forbidden", "Modeling permission required");
}

function assertRegistryReader(account: Account): void {
  if (!canReadRegistry(account))
    throw new HttpProblem(
      403,
      "forbidden",
      "Modeling or administrator permission required",
    );
}

function reportProblem(
  reply: FastifyReply,
  status: 400 | 422,
  validation: ModelValidationReport,
) {
  const problem =
    status === 400
      ? problemDetails(400, "invalid-xml", "Invalid BPMN XML")
      : problemDetails(422, "invalid-model", "Model is not deployable");
  return reply
    .code(status)
    .type("application/problem+json")
    .send({ ...problem, validation });
}

function versionView(version: StoredModelVersion) {
  const { id, modelId, deploymentId, deployedAt, versionNumber, archived } =
    version;
  return { id, modelId, deploymentId, deployedAt, versionNumber, archived };
}

function deploymentView(version: StoredModelVersion) {
  const {
    id: versionId,
    modelId,
    deploymentId: id,
    deployedAt,
    versionNumber,
    validation,
  } = version;
  return { id, modelId, versionId, deployedAt, versionNumber, validation };
}

function modelView(
  model: StoredModel,
  versions: readonly StoredModelVersion[],
  capabilities: ReadonlySet<BpmnCapability>,
) {
  const latest = newestStartableVersion(versions, capabilities);
  return {
    id: model.id,
    bpmnIdentity: model.bpmnIdentity,
    startable: latest !== undefined,
    ...(latest === undefined ? {} : { defaultVersionId: latest.id }),
  };
}

function readXml(request: FastifyRequest<{ Body: string }>): string {
  if (
    request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
    "application/xml"
  )
    throw new HttpProblem(
      415,
      "unsupported-media-type",
      "BPMN submission requires application/xml",
    );
  if (typeof request.body !== "string")
    throw new HttpProblem(
      400,
      "invalid-xml",
      "A BPMN XML document is required",
    );
  return request.body;
}

export function registerModelRoutes(
  app: FastifyInstance,
  persistence: Persistence,
  modelRegistry: ModelRegistryConfiguration,
): void {
  const prefix = "/api/v1";
  const { availableCapabilities, serviceHandlerContracts, behaviorLimits } =
    modelRegistry;
  app.addContentTypeParser(
    "application/xml",
    { parseAs: "buffer" },
    (_request, payload, done) => {
      try {
        if (typeof payload === "string")
          throw new TypeError("Expected XML bytes");
        const xml = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(payload);
        done(null, xml);
      } catch {
        done(new HttpProblem(400, "invalid-xml", "BPMN XML must be UTF-8"));
      }
    },
  );

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  function forActor<T>(
    request: FastifyRequest,
    work: (tx: StorageTransaction, actor: Account) => T | Promise<T>,
  ): Promise<T> {
    return persistence.transaction(async (tx) =>
      work(tx, await requireActor(tx, request)),
    );
  }

  function asModelManager<T>(
    request: FastifyRequest,
    work: (tx: StorageTransaction, actor: Account) => T | Promise<T>,
  ): Promise<T> {
    return forActor(request, (tx, actor) => {
      assertModelManager(actor);
      return work(tx, actor);
    });
  }

  function withModelRead<T>(
    request: FastifyRequest,
    work: (
      tx: StorageTransaction,
      visible: (version: StoredModelVersion) => boolean,
    ) => Promise<T>,
  ): Promise<T> {
    return forActor(request, async (tx, actor) => {
      if (canReadRegistry(actor)) return work(tx, () => true);
      const versions = await modelRegistry.authorizedVersionIds?.(tx, actor);
      const canStart = actor.permissions.includes("process_start");
      return work(
        tx,
        (version) =>
          (versions?.has(version.id) ?? false) ||
          (canStart &&
            !version.archived &&
            hasVersionCapabilities(version, availableCapabilities)),
      );
    });
  }

  const submit = async (
    request: FastifyRequest<{ Body: string }>,
    reply: FastifyReply,
    deploy: boolean,
  ) => {
    const xml = readXml(request);
    // Keep potentially expensive parsing and checking outside the write tx.
    await asModelManager(request, () => undefined);
    const inspection = inspectModel(xml, availableCapabilities, behaviorLimits);
    if (inspection.status === "rejected") {
      if (inspection.malformed)
        return reportProblem(reply, 400, inspection.report);
      return deploy
        ? reportProblem(reply, 422, inspection.report)
        : inspection.report;
    }
    const result = await asModelManager(request, async (tx, actor) => {
      const { validation, roleBindings } = await bindModelRoles(
        tx,
        inspection,
        serviceHandlerContracts,
      );
      const version =
        deploy && validation.deployable
          ? await recordDeployment(
              tx,
              inspection.model,
              validation,
              roleBindings,
              actor,
            )
          : undefined;
      return { validation, version };
    });
    if (!deploy) return result.validation;
    if (!result.version) return reportProblem(reply, 422, result.validation);
    const view = deploymentView(result.version);
    return reply
      .code(201)
      .header("Location", `${prefix}/deployments/${view.id}`)
      .send(view);
  };

  app.post<{ Body: string }>(
    `${prefix}/model-validations`,
    { bodyLimit: 1_000_000 },
    (request, reply) => submit(request, reply, false),
  );
  app.post<{ Body: string }>(
    `${prefix}/deployments`,
    { bodyLimit: 1_000_000 },
    (request, reply) => submit(request, reply, true),
  );

  app.get<{ Params: DeploymentParams }>(
    `${prefix}/deployments/:deploymentId`,
    (request) =>
      forActor(request, async (tx, actor) => {
        assertRegistryReader(actor);
        const deployment = await getDeployment(tx, request.params.deploymentId);
        if (!deployment)
          throw new HttpProblem(
            404,
            "deployment-not-found",
            "Deployment not found",
          );
        return deploymentView(deployment);
      }),
  );

  app.get<{ Querystring: PageQuery }>(`${prefix}/models`, (request) =>
    withModelRead(request, async (tx, visible) => {
      const models = [];
      for (const model of await listModels(tx)) {
        const selected = (await listModelVersions(tx, model)).filter(visible);
        if (selected.length !== 0)
          models.push(modelView(model, selected, availableCapabilities));
      }
      return paginate("models", models, ({ id }) => id, request.query);
    }),
  );

  app.get<{ Params: ModelParams }>(`${prefix}/models/:modelId`, (request) =>
    withModelRead(request, async (tx, visible) => {
      const model = await getModel(tx, request.params.modelId);
      if (!model) throw missingModel();
      const versions = (await listModelVersions(tx, model)).filter(visible);
      if (versions.length === 0) throw missingModel();
      return modelView(model, versions, availableCapabilities);
    }),
  );

  app.get<{ Params: ModelParams; Querystring: VersionQuery }>(
    `${prefix}/models/:modelId/versions`,
    (request) =>
      withModelRead(request, async (tx, visible) => {
        const { modelId } = request.params;
        const { includeArchived, ...query } = request.query;
        if (
          includeArchived !== undefined &&
          includeArchived !== "true" &&
          includeArchived !== "false"
        )
          throw new HttpProblem(
            400,
            "invalid-include-archived",
            "includeArchived must be true or false",
          );
        const model = await getModel(tx, modelId);
        if (!model) throw missingModel();
        const versions = (await listModelVersions(tx, model)).filter(visible);
        if (versions.length === 0) throw missingModel();
        const all = includeArchived === "true";
        return paginate(
          `model-versions:${modelId}:${all}`,
          versions.filter(({ archived }) => all || !archived).map(versionView),
          ({ versionNumber }) => String(versionNumber).padStart(16, "0"),
          query,
        );
      }),
  );

  app.get<{ Params: ModelParams; Querystring: PageQuery }>(
    `${prefix}/models/:modelId/history`,
    (request) =>
      forActor(request, async (tx, actor) => {
        assertRegistryReader(actor);
        const { modelId } = request.params;
        if (!(await getModel(tx, modelId))) throw missingModel();
        return paginate(
          `model-history:${modelId}`,
          await listModelHistory(tx, modelId),
          ({ at, id }) => `${at}/${id}`,
          request.query,
        );
      }),
  );

  function readVersion<T>(
    request: FastifyRequest<{ Params: VersionParams }>,
    read: (version: StoredModelVersion) => T,
  ): Promise<T> {
    return withModelRead(request, async (tx, visible) => {
      const version = await getModelVersion(tx, request.params.versionId);
      if (!version || !visible(version)) throw missingVersion();
      return read(version);
    });
  }

  app.get<{ Params: VersionParams }>(
    `${prefix}/model-versions/:versionId`,
    (request) =>
      readVersion(request, (version) => ({
        ...versionView(version),
        validation: version.validation,
        roleBindings: version.roleBindings,
      })),
  );

  app.get<{ Params: VersionParams }>(
    `${prefix}/model-versions/:versionId/bpmn`,
    async (request, reply) => {
      const xml = await readVersion(
        request,
        (version) => version.definition.originalXml,
      );
      return reply
        .type("application/xml; charset=utf-8")
        .header("Content-Security-Policy", "sandbox")
        .header("X-Content-Type-Options", "nosniff")
        .send(xml);
    },
  );

  app.get<{ Params: VersionParams }>(
    `${prefix}/model-versions/:versionId/start-data-schema`,
    (request) => readVersion(request, startSchemaFor),
  );

  for (const name of ["archive", "reactivate"] as const) {
    app.post<{ Params: VersionParams }>(
      `${prefix}/model-versions/:versionId/${name}`,
      async (request, reply) => {
        if (request.body !== undefined)
          throw new HttpProblem(
            400,
            "unexpected-body",
            "This operation takes no request body",
          );
        await asModelManager(request, (tx, actor) =>
          setArchived(tx, request.params.versionId, name === "archive", actor),
        );
        return reply.code(204).send();
      },
    );
  }

  app.get(`${prefix}/capabilities`, (request) =>
    forActor(request, () => ({
      implementation: { name: "getriebe-ts", version: "0.0.0" },
      catalog: { id: "getriebe-bpmn-profile", version: "1" },
      features: knownCapabilities.map((id) => ({
        id,
        status: availableCapabilities.has(id) ? "supported" : "unsupported",
      })),
    })),
  );
}
