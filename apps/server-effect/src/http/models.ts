import type { BpmnCapability } from "@getriebe/bpmn";
import type { StorageTransaction } from "@getriebe/persistence";
import { Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import type { ModelRegistryConfiguration } from "../models/registry.ts";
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
  ModelNotFound,
  type ModelVersionFailure,
  ModelVersionNotFound,
  newestStartableVersion,
  recordDeployment,
  type StoredModel,
  type StoredModelVersion,
  setArchived,
  startSchemaFor,
} from "../models/versions.ts";
import {
  type StorageFailure,
  storageOperation,
  type TransactionService,
} from "../persistence/transactions.ts";
import { requireActorEffect } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import {
  HttpProblem,
  httpEffect,
  httpFailure,
  problemDetails,
} from "./problems.ts";
import type { Reply, RequestContext, Routes } from "./transport.ts";

export {
  configureModelRegistry,
  type ModelRegistryConfiguration,
  type ModelRegistryOptions,
} from "../models/registry.ts";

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

function requireRegistryReader(
  account: Account,
): Effect.Effect<void, HttpProblem> {
  return canReadRegistry(account)
    ? Effect.void
    : Effect.fail(
        new HttpProblem(
          403,
          "forbidden",
          "Modeling or administrator permission required",
        ),
      );
}

function reportProblem(
  reply: Reply,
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

function readXml(request: RequestContext<{ Body: string }>): string {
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

type ModelRouteFailure = ModelVersionFailure | StorageFailure | HttpProblem;

export function modelHttpFailure(error: ModelRouteFailure): HttpProblem {
  if (error instanceof HttpProblem) return error;
  switch (error._tag) {
    case "ModelNotFound":
      return new HttpProblem(404, "model-not-found", "Model not found");
    case "ModelVersionNotFound":
      return new HttpProblem(
        404,
        "model-version-not-found",
        "Model version not found",
      );
    case "ModelVersionArchived":
      return new HttpProblem(
        409,
        "model-version-archived",
        "Model version is archived",
      );
    case "ModelVersionNotStartable":
      return new HttpProblem(
        409,
        "model-version-not-startable",
        "Model version requires unavailable runtime capabilities",
      );
    case "NoStartableVersion":
      return new HttpProblem(
        409,
        "no-startable-version",
        "Model has no startable version",
      );
    default:
      return httpFailure(error);
  }
}

export function registerModelRoutes(
  app: Routes,
  transactions: TransactionService,
  modelRegistry: ModelRegistryConfiguration,
): void {
  const prefix = "/api/v1";
  const { availableCapabilities, serviceHandlerContracts, behaviorLimits } =
    modelRegistry;

  function forActor<T, E extends ModelRouteFailure>(
    request: RequestContext,
    work: (tx: StorageTransaction, actor: Account) => Effect.Effect<T, E>,
  ): Effect.Effect<T, HttpProblem> {
    return transactions
      .run((tx) =>
        requireActorEffect(tx, request).pipe(
          Effect.flatMap((actor) => work(tx, actor)),
        ),
      )
      .pipe(Effect.mapError(modelHttpFailure));
  }

  function asModelManager<T, E extends ModelRouteFailure>(
    request: RequestContext,
    work: (tx: StorageTransaction, actor: Account) => Effect.Effect<T, E>,
  ): Effect.Effect<T, HttpProblem> {
    return forActor<T, E | HttpProblem>(request, (tx, actor) =>
      actor.permissions.includes("model_manage")
        ? work(tx, actor)
        : Effect.fail(
            new HttpProblem(403, "forbidden", "Modeling permission required"),
          ),
    );
  }

  function withModelRead<T, E extends ModelRouteFailure>(
    request: RequestContext,
    work: (
      tx: StorageTransaction,
      visible: (version: StoredModelVersion) => boolean,
    ) => Effect.Effect<T, E>,
  ): Effect.Effect<T, HttpProblem> {
    return forActor(request, (tx, actor) =>
      Effect.gen(function* () {
        if (canReadRegistry(actor)) return yield* work(tx, () => true);
        const versions = yield* modelRegistry.authorizedVersionIds(tx, actor);
        const canStart = actor.permissions.includes("process_start");
        return yield* work(
          tx,
          (version) =>
            versions.has(version.id) ||
            (canStart &&
              !version.archived &&
              hasVersionCapabilities(version, availableCapabilities)),
        );
      }),
    );
  }

  const submit = Effect.fn("Http.Models.submit")(function* (
    request: RequestContext<{ Body: string }>,
    reply: Reply,
    deploy: boolean,
  ) {
    const xml = yield* httpEffect(() => readXml(request));
    yield* asModelManager(request, () => Effect.void);
    // Keep potentially expensive parsing and checking outside the write tx.
    const inspection = inspectModel(xml, availableCapabilities, behaviorLimits);
    if (inspection.status === "rejected") {
      if (inspection.malformed)
        return reportProblem(reply, 400, inspection.report);
      return deploy
        ? reportProblem(reply, 422, inspection.report)
        : inspection.report;
    }
    const result = yield* asModelManager(request, (tx, actor) =>
      Effect.gen(function* () {
        const { validation, roleBindings } = yield* bindModelRoles(
          tx,
          inspection,
          serviceHandlerContracts,
        );
        const version =
          deploy && validation.deployable
            ? yield* recordDeployment(
                tx,
                inspection.model,
                validation,
                roleBindings,
                actor,
              )
            : undefined;
        return { validation, version };
      }),
    );
    if (!deploy) return result.validation;
    if (!result.version) return reportProblem(reply, 422, result.validation);
    const view = deploymentView(result.version);
    return reply
      .code(201)
      .header("Location", `${prefix}/deployments/${view.id}`)
      .send(view);
  });

  app.post<{ Body: string }>(
    `${prefix}/model-validations`,
    { bodyLimit: 1_000_000, input: "xml" },
    (request, reply) => submit(request, reply, false),
  );
  app.post<{ Body: string }>(
    `${prefix}/deployments`,
    { bodyLimit: 1_000_000, input: "xml" },
    (request, reply) => submit(request, reply, true),
  );

  app.get<{ Params: DeploymentParams }>(
    `${prefix}/deployments/:deploymentId`,
    (request) =>
      forActor(request, (tx, actor) =>
        Effect.gen(function* () {
          yield* requireRegistryReader(actor);
          const deployment = yield* storageOperation(() =>
            getDeployment(tx, request.params.deploymentId),
          );
          if (!deployment)
            return yield* Effect.fail(
              new HttpProblem(
                404,
                "deployment-not-found",
                "Deployment not found",
              ),
            );
          return deploymentView(deployment);
        }),
      ),
  );

  app.get<{ Querystring: PageQuery }>(`${prefix}/models`, (request) =>
    withModelRead(request, (tx, visible) =>
      Effect.gen(function* () {
        const models: ReturnType<typeof modelView>[] = [];
        for (const model of yield* storageOperation(() => listModels(tx))) {
          const versions = yield* storageOperation(() =>
            listModelVersions(tx, model),
          );
          const selected = versions.filter(visible);
          if (selected.length !== 0)
            models.push(modelView(model, selected, availableCapabilities));
        }
        return yield* httpEffect(() =>
          paginate("models", models, ({ id }) => id, request.query),
        );
      }),
    ),
  );

  const readVisibleModel = Effect.fn("Http.Models.readVisibleModel")(function* (
    tx: StorageTransaction,
    modelId: string,
    visible: (version: StoredModelVersion) => boolean,
  ) {
    const model = yield* storageOperation(() => getModel(tx, modelId));
    if (!model) return yield* new ModelNotFound();
    const versions = yield* storageOperation(() =>
      listModelVersions(tx, model),
    );
    const selected = versions.filter(visible);
    if (selected.length === 0) return yield* new ModelNotFound();
    return { model, versions: selected };
  });

  app.get<{ Params: ModelParams }>(`${prefix}/models/:modelId`, (request) =>
    withModelRead(request, (tx, visible) =>
      readVisibleModel(tx, request.params.modelId, visible).pipe(
        Effect.map(({ model, versions }) =>
          modelView(model, versions, availableCapabilities),
        ),
      ),
    ),
  );

  app.get<{ Params: ModelParams; Querystring: VersionQuery }>(
    `${prefix}/models/:modelId/versions`,
    (request) =>
      withModelRead(request, (tx, visible) =>
        Effect.gen(function* () {
          const { modelId } = request.params;
          const { includeArchived, ...query } = request.query;
          if (
            includeArchived !== undefined &&
            includeArchived !== "true" &&
            includeArchived !== "false"
          )
            return yield* Effect.fail(
              new HttpProblem(
                400,
                "invalid-include-archived",
                "includeArchived must be true or false",
              ),
            );
          const { versions } = yield* readVisibleModel(tx, modelId, visible);
          const all = includeArchived === "true";
          return yield* httpEffect(() =>
            paginate(
              `model-versions:${modelId}:${all}`,
              versions
                .filter(({ archived }) => all || !archived)
                .map(versionView),
              ({ versionNumber }) => String(versionNumber).padStart(16, "0"),
              query,
            ),
          );
        }),
      ),
  );

  app.get<{ Params: ModelParams; Querystring: PageQuery }>(
    `${prefix}/models/:modelId/history`,
    (request) =>
      forActor(request, (tx, actor) =>
        Effect.gen(function* () {
          yield* requireRegistryReader(actor);
          const { modelId } = request.params;
          const model = yield* storageOperation(() => getModel(tx, modelId));
          if (!model) return yield* new ModelNotFound();
          const history = yield* storageOperation(() =>
            listModelHistory(tx, modelId),
          );
          return yield* httpEffect(() =>
            paginate(
              `model-history:${modelId}`,
              history,
              ({ at, id }) => `${at}/${id}`,
              request.query,
            ),
          );
        }),
      ),
  );

  function readVersion<T>(
    request: RequestContext<{ Params: VersionParams }>,
    read: (version: StoredModelVersion) => T,
  ): Effect.Effect<T, HttpProblem> {
    return withModelRead(request, (tx, visible) =>
      Effect.gen(function* () {
        const version = yield* storageOperation(() =>
          getModelVersion(tx, request.params.versionId),
        );
        if (!version || !visible(version))
          return yield* new ModelVersionNotFound();
        return read(version);
      }),
    );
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
    (request, reply) =>
      readVersion(request, ({ definition }) => definition.originalXml).pipe(
        Effect.map((xml) =>
          reply
            .type("application/xml; charset=utf-8")
            .header("Content-Security-Policy", "sandbox")
            .header("X-Content-Type-Options", "nosniff")
            .send(xml),
        ),
      ),
  );

  app.get<{ Params: VersionParams }>(
    `${prefix}/model-versions/:versionId/start-data-schema`,
    (request) => readVersion(request, startSchemaFor),
  );

  for (const name of ["archive", "reactivate"] as const) {
    app.post<{ Params: VersionParams }>(
      `${prefix}/model-versions/:versionId/${name}`,
      (request, reply) =>
        Effect.gen(function* () {
          if (request.body !== undefined)
            return yield* Effect.fail(
              new HttpProblem(
                400,
                "unexpected-body",
                "This operation takes no request body",
              ),
            );
          yield* asModelManager(request, (tx, actor) =>
            setArchived(
              tx,
              request.params.versionId,
              name === "archive",
              actor,
            ),
          );
          return reply.code(204).send();
        }),
    );
  }

  app.get(`${prefix}/capabilities`, (request) =>
    forActor(request, () =>
      Effect.succeed({
        implementation: { name: "getriebe-ts", version: "0.0.0" },
        catalog: { id: "getriebe-bpmn-profile", version: "1" },
        features: knownCapabilities.map((id) => ({
          id,
          status: availableCapabilities.has(id) ? "supported" : "unsupported",
        })),
      }),
    ),
  );
}
