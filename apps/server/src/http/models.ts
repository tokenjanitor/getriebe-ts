import type { BpmnCapability } from "@getriebe/bpmn";
import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import type { Account } from "../auth/accounts.ts";
import { checkMessageAdapters } from "../messages/adapter.ts";
import { checkMessageContracts } from "../messages/registry.ts";
import { bindModelCalls } from "../models/calls.ts";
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
  hasNoneStart,
  hasVersionCapabilities,
  listModelHistory,
  listModels,
  listModelVersions,
  ModelNotFound,
  type ModelVersionFailure,
  ModelVersionNotFound,
  newestManualStartableVersion,
  recordDeployment,
  type StoredModel,
  type StoredModelVersion,
  setArchived,
  startSchemaFor,
} from "../models/versions.ts";
import type {
  StorageFailure,
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import { connectorMetadata } from "../services/connectors.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  pageOf,
  pageQuery,
  problem,
  problemWith,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import {
  bpmnBundle,
  bpmnResponse,
  bpmnSubmission,
  capabilitiesBody,
  capabilityIds,
  deploymentBody,
  modelBody,
  modelHistoryBody,
  modelValidationBody,
  startSchemaBody,
  versionBody,
  versionSummaryBody,
} from "./model-schemas.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import {
  HttpProblem,
  httpEffect,
  httpFailure,
  problemDetails,
} from "./problems.ts";
import {
  jsonResponse,
  type QueryValue,
  type RequestContext,
} from "./transport.ts";

export {
  configureModelRegistry,
  type ModelRegistryConfiguration,
  type ModelRegistryOptions,
} from "../models/registry.ts";

const prefix = "/api/v1";
const modelParams = { modelId: Schema.String };
const versionParams = { versionId: Schema.String };
const storageErrors = [problem(401), problem(409), problem(503)] as const;
const itemErrors = [...storageErrors, problem(404)] as const;
const invalidXml = problemWith(400, { validation: modelValidationBody });
const invalidModel = problemWith(422, { validation: modelValidationBody });

export const modelGroup = HttpApiGroup.make("models")
  .add(
    HttpApiEndpoint.post("validateModel", `${prefix}/model-validations`, {
      payload: bpmnSubmission,
      success: jsonSuccess(modelValidationBody),
      error: [...storageErrors, invalidXml],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Check whether a model can be deployed",
        description:
          "Requires `model_manage`. Send BPMN XML or a JSON bundle containing `bpmn` and the local `schemaFiles`. The check creates no deployment. A report with `deployable: false` can return 200. Malformed XML returns 400.",
      }),
    ),
    HttpApiEndpoint.post("deployModel", `${prefix}/deployments`, {
      payload: bpmnSubmission,
      success: HttpApiSchema.WithHeaders(jsonSuccess(deploymentBody, 201), {
        location: Schema.String,
      }),
      error: [...storageErrors, invalidXml, invalidModel],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Deploy a new version of a BPMN model",
        description:
          "Requires `model_manage`. A model that fails deployment checks returns 422 with a validation report. On success, keep the deployment, model, and version IDs. Each successful request creates a new version. After a timeout or `commit-unknown`, inspect the model’s history before sending another request.",
      }),
    ),
    HttpApiEndpoint.get(
      "getDeployment",
      `${prefix}/deployments/:deploymentId`,
      {
        params: { deploymentId: Schema.String },
        success: jsonSuccess(deploymentBody),
        error: itemErrors,
      },
    ).annotate(OpenApi.Summary, "Get a deployment and its validation report"),
    HttpApiEndpoint.get("listModels", `${prefix}/models`, {
      query: pageQuery,
      success: jsonSuccess(pageOf(modelBody)),
      error: storageErrors,
    }).annotate(OpenApi.Summary, "List visible BPMN models"),
    HttpApiEndpoint.get("getModel", `${prefix}/models/:modelId`, {
      params: modelParams,
      success: jsonSuccess(modelBody),
      error: itemErrors,
    }).annotate(OpenApi.Summary, "Get a BPMN model and its default version"),
    HttpApiEndpoint.get("listVersions", `${prefix}/models/:modelId/versions`, {
      params: modelParams,
      query: {
        ...pageQuery,
        includeArchived: Schema.optional(
          Schema.String.annotate({
            description:
              "Set to true to include archived versions. Defaults to false.",
          }),
        ),
      },
      success: jsonSuccess(pageOf(versionSummaryBody)),
      error: itemErrors,
    }).annotate(OpenApi.Summary, "List visible versions of a model"),
    HttpApiEndpoint.get("getHistory", `${prefix}/models/:modelId/history`, {
      params: modelParams,
      query: pageQuery,
      success: jsonSuccess(pageOf(modelHistoryBody)),
      error: itemErrors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "List a model’s deployment and version history",
        description: "Requires `admin` or `model_manage`.",
      }),
    ),
    HttpApiEndpoint.get("getVersion", `${prefix}/model-versions/:versionId`, {
      params: versionParams,
      success: jsonSuccess(versionBody),
      error: itemErrors,
    }).annotate(OpenApi.Summary, "Get a published model version"),
    HttpApiEndpoint.get("getBpmn", `${prefix}/model-versions/:versionId/bpmn`, {
      params: versionParams,
      success: bpmnResponse,
      error: itemErrors,
    }).annotate(OpenApi.Summary, "Download a version’s BPMN XML"),
    HttpApiEndpoint.get(
      "getSchemaFiles",
      `${prefix}/model-versions/:versionId/schema-files`,
      {
        params: versionParams,
        success: jsonSuccess(Schema.Record(Schema.String, Schema.String)),
        error: itemErrors,
      },
    ).annotate(OpenApi.Summary, "Get the XSD files stored with a version"),
    HttpApiEndpoint.get(
      "getStartSchema",
      `${prefix}/model-versions/:versionId/start-data-schema`,
      {
        params: versionParams,
        success: jsonSuccess(startSchemaBody),
        error: itemErrors,
      },
    ).annotate(OpenApi.Summary, "Get the input schema for starting a version"),
    HttpApiEndpoint.post(
      "archive",
      `${prefix}/model-versions/:versionId/archive`,
      {
        params: versionParams,
        success: HttpApiSchema.NoContent,
        error: itemErrors,
      },
    ).annotateMerge(
      OpenApi.annotations({
        summary: "Archive a model version",
        description:
          "Requires `model_manage`. Archiving prevents direct starts and new Call Activity bindings to this version. Existing callers keep their recorded target versions.",
      }),
    ),
    HttpApiEndpoint.post(
      "reactivate",
      `${prefix}/model-versions/:versionId/reactivate`,
      {
        params: versionParams,
        success: HttpApiSchema.NoContent,
        error: itemErrors,
      },
    ).annotateMerge(
      OpenApi.annotations({
        summary: "Reactivate an archived model version",
        description:
          "Requires `model_manage`. The version can be selected again when its runtime capabilities are available.",
      }),
    ),
    HttpApiEndpoint.get("getCapabilities", `${prefix}/capabilities`, {
      success: jsonSuccess(capabilitiesBody),
      error: storageErrors,
    }).annotate(OpenApi.Summary, "Get effective BPMN capabilities and limits"),
  )
  .middleware(BrowserGuard);

const modelApi = HttpApi.make(apiIdentifier).add(modelGroup);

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
  includeArchived?: QueryValue;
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

function reportProblem(status: 400 | 422, validation: ModelValidationReport) {
  const problem =
    status === 400
      ? problemDetails(400, "invalid-xml", "Invalid BPMN XML")
      : problemDetails(422, "invalid-model", "Model is not deployable");
  return jsonResponse(
    { ...problem, validation },
    {
      status,
      contentType: "application/problem+json",
    },
  );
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
  const latest = newestManualStartableVersion(versions, capabilities);
  return {
    id: model.id,
    bpmnIdentity: model.bpmnIdentity,
    startable: latest !== undefined,
    ...(latest === undefined ? {} : { defaultVersionId: latest.id }),
  };
}

const decodeBpmnBundle = Schema.decodeUnknownEffect(bpmnBundle, {
  onExcessProperty: "error",
});

function readSubmission(request: RequestContext<{ Body: unknown }>) {
  if (
    request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ===
    "application/xml"
  )
    return typeof request.body === "string"
      ? Effect.succeed({ bpmn: request.body, schemaFiles: undefined })
      : Effect.fail(
          new HttpProblem(
            400,
            "invalid-xml",
            "A BPMN XML document is required",
          ),
        );
  return decodeBpmnBundle(request.body).pipe(
    Effect.mapError(
      () =>
        new HttpProblem(
          400,
          "invalid-model-bundle",
          "Expected BPMN XML and a map of local XSD files",
        ),
    ),
  );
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

export function modelHandlers(
  transactions: TransactionService,
  modelRegistry: ModelRegistryConfiguration,
) {
  const {
    availableCapabilities,
    serviceHandlerContracts,
    connectors,
    behaviorLimits,
    javascriptEvaluator,
    messageAdapters,
  } = modelRegistry;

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
              hasNoneStart(version) &&
              hasVersionCapabilities(version, availableCapabilities)),
        );
      }),
    );
  }

  const submit = Effect.fn("Http.Models.submit")(function* (
    request: RequestContext<{ Body: unknown }>,
    deploy: boolean,
  ) {
    const { bpmn, schemaFiles } = yield* readSubmission(request);
    yield* asModelManager(request, () => Effect.void);
    // Keep potentially expensive parsing and checking outside the write tx.
    const inspection = yield* Effect.promise(() =>
      inspectModel(
        bpmn,
        availableCapabilities,
        behaviorLimits,
        javascriptEvaluator,
        schemaFiles,
      ),
    );
    if (inspection.status === "rejected") {
      return {
        malformed: inspection.malformed,
        validation: inspection.report,
        version: undefined,
      };
    }
    const result = yield* asModelManager(request, (tx, actor) =>
      Effect.gen(function* () {
        const { validation: roleValidation, roleBindings } =
          yield* bindModelRoles(
            tx,
            inspection,
            serviceHandlerContracts,
            connectors,
          );
        const messageDiagnostics = [
          ...checkMessageAdapters(inspection.model, messageAdapters),
          ...(yield* checkMessageContracts(tx, inspection.model)),
        ];
        const { validation, boundCalls } = yield* bindModelCalls(
          tx,
          inspection.model,
          {
            ...roleValidation,
            deployable:
              roleValidation.deployable && messageDiagnostics.length === 0,
            diagnostics: [...roleValidation.diagnostics, ...messageDiagnostics],
          },
          availableCapabilities,
          behaviorLimits,
        );
        const version =
          deploy && validation.deployable
            ? yield* recordDeployment(
                tx,
                inspection.model,
                validation,
                roleBindings,
                actor,
                boundCalls,
              )
            : undefined;
        return { validation, version };
      }),
    );
    return { ...result, malformed: false };
  });

  const readVisibleModel = Effect.fn("Http.Models.readVisibleModel")(function* (
    tx: StorageTransaction,
    modelId: string,
    visible: (version: StoredModelVersion) => boolean,
  ) {
    const model = yield* getModel(tx, modelId);
    if (!model) return yield* new ModelNotFound();
    const versions = yield* listModelVersions(tx, model);
    const selected = versions.filter(visible);
    if (selected.length === 0) return yield* new ModelNotFound();
    return { model, versions: selected };
  });

  function readVersion<T>(
    request: RequestContext<{ Params: VersionParams }>,
    read: (version: StoredModelVersion) => T,
  ): Effect.Effect<T, HttpProblem> {
    return withModelRead(request, (tx, visible) =>
      Effect.gen(function* () {
        const version = yield* getModelVersion(tx, request.params.versionId);
        if (!version || !visible(version))
          return yield* new ModelVersionNotFound();
        return read(version);
      }),
    );
  }

  const setVersionArchived = (archive: boolean) =>
    browserHandler((request: RequestContext<{ Params: VersionParams }>) =>
      Effect.gen(function* () {
        if (request.body !== undefined) {
          return yield* Effect.fail(
            new HttpProblem(
              400,
              "unexpected-body",
              "This operation takes no request body",
            ),
          );
        }
        yield* asModelManager(request, (tx, actor) =>
          setArchived(tx, request.params.versionId, archive, actor),
        );
      }),
    );

  return HttpApiBuilder.group(modelApi, "models", (handlers) =>
    handlers
      .handleRaw(
        "validateModel",
        browserHandler(
          (request: RequestContext<{ Body: unknown }>) =>
            Effect.gen(function* () {
              const { malformed, validation } = yield* submit(request, false);
              return malformed
                ? yield* reportProblem(400, validation)
                : validation;
            }),
          { input: "model" },
        ),
      )
      .handleRaw(
        "deployModel",
        browserHandler(
          (request: RequestContext<{ Body: unknown }>) =>
            Effect.gen(function* () {
              const { malformed, validation, version } = yield* submit(
                request,
                true,
              );
              if (malformed) return yield* reportProblem(400, validation);
              if (version === undefined)
                return yield* reportProblem(422, validation);
              const view = deploymentView(version);
              return HttpApiSchema.withHeaders({
                body: view,
                headers: { location: `${prefix}/deployments/${view.id}` },
              });
            }),
          { input: "model" },
        ),
      )
      .handle(
        "getDeployment",
        browserHandler(
          (request: RequestContext<{ Params: DeploymentParams }>) =>
            forActor(request, (tx, actor) =>
              Effect.gen(function* () {
                yield* requireRegistryReader(actor);
                const deployment = yield* getDeployment(
                  tx,
                  request.params.deploymentId,
                );
                if (!deployment) {
                  return yield* Effect.fail(
                    new HttpProblem(
                      404,
                      "deployment-not-found",
                      "Deployment not found",
                    ),
                  );
                }
                return deploymentView(deployment);
              }),
            ),
        ),
      )
      .handle(
        "listModels",
        browserHandler((request: RequestContext<{ Querystring: PageQuery }>) =>
          withModelRead(request, (tx, visible) =>
            Effect.gen(function* () {
              const models: ReturnType<typeof modelView>[] = [];
              for (const model of yield* listModels(tx)) {
                const versions = yield* listModelVersions(tx, model);
                const selected = versions.filter(visible);
                if (selected.length !== 0) {
                  models.push(
                    modelView(model, selected, availableCapabilities),
                  );
                }
              }
              return yield* httpEffect(() =>
                paginate("models", models, ({ id }) => id, request.query),
              );
            }),
          ),
        ),
      )
      .handle(
        "getModel",
        browserHandler((request: RequestContext<{ Params: ModelParams }>) =>
          withModelRead(request, (tx, visible) =>
            readVisibleModel(tx, request.params.modelId, visible).pipe(
              Effect.map(({ model, versions }) =>
                modelView(model, versions, availableCapabilities),
              ),
            ),
          ),
        ),
      )
      .handle(
        "listVersions",
        browserHandler(
          (
            request: RequestContext<{
              Params: ModelParams;
              Querystring: VersionQuery;
            }>,
          ) =>
            withModelRead(request, (tx, visible) =>
              Effect.gen(function* () {
                const { modelId } = request.params;
                const { includeArchived, ...query } = request.query;
                if (
                  includeArchived !== undefined &&
                  includeArchived !== "true" &&
                  includeArchived !== "false"
                ) {
                  return yield* Effect.fail(
                    new HttpProblem(
                      400,
                      "invalid-include-archived",
                      "includeArchived must be true or false",
                    ),
                  );
                }
                const { versions } = yield* readVisibleModel(
                  tx,
                  modelId,
                  visible,
                );
                const all = includeArchived === "true";
                return yield* httpEffect(() =>
                  paginate(
                    `model-versions:${modelId}:${all}`,
                    versions
                      .filter(({ archived }) => all || !archived)
                      .map(versionView),
                    ({ versionNumber }) =>
                      String(versionNumber).padStart(16, "0"),
                    query,
                  ),
                );
              }),
            ),
        ),
      )
      .handle(
        "getHistory",
        browserHandler(
          (
            request: RequestContext<{
              Params: ModelParams;
              Querystring: PageQuery;
            }>,
          ) =>
            forActor(request, (tx, actor) =>
              Effect.gen(function* () {
                yield* requireRegistryReader(actor);
                const { modelId } = request.params;
                const model = yield* getModel(tx, modelId);
                if (!model) return yield* new ModelNotFound();
                const history = yield* listModelHistory(tx, modelId);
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
        ),
      )
      .handle(
        "getVersion",
        browserHandler((request: RequestContext<{ Params: VersionParams }>) =>
          readVersion(request, (version) => ({
            ...versionView(version),
            validation: version.validation,
            roleBindings: version.roleBindings,
            ...(version.boundCalls === undefined
              ? {}
              : { callBindings: version.boundCalls.callBindings }),
            ...(version.definition.processInterface === undefined
              ? {}
              : { processInterface: version.definition.processInterface }),
          })),
        ),
      )
      .handle(
        "getBpmn",
        browserHandler((request: RequestContext<{ Params: VersionParams }>) =>
          readVersion(request, ({ definition }) =>
            HttpApiSchema.withHeaders({
              body: definition.originalXml,
              headers: {
                "content-security-policy": "sandbox",
                "x-content-type-options": "nosniff",
              } as const,
            }),
          ),
        ),
      )
      .handle(
        "getSchemaFiles",
        browserHandler((request: RequestContext<{ Params: VersionParams }>) =>
          readVersion(
            request,
            ({ definition }) => definition.schemaFiles ?? {},
          ),
        ),
      )
      .handle(
        "getStartSchema",
        browserHandler((request: RequestContext<{ Params: VersionParams }>) =>
          readVersion(request, startSchemaFor),
        ),
      )
      .handleRaw("archive", setVersionArchived(true))
      .handleRaw("reactivate", setVersionArchived(false))
      .handle(
        "getCapabilities",
        browserHandler((request) =>
          forActor(request, () =>
            Effect.succeed({
              implementation: { name: "getriebe-ts", version: "0.0.0" },
              catalog: { id: "getriebe-bpmn-profile", version: "1" },
              connectors: availableCapabilities.has("service-task")
                ? [...connectors.values()].map(connectorMetadata)
                : [],
              features: capabilityIds.map(
                (id) =>
                  ({
                    id,
                    status: availableCapabilities.has(id)
                      ? "supported"
                      : "unsupported",
                  }) as const,
              ),
            }),
          ),
        ),
      ),
  );
}
