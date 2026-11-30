import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import { canReadProcessInstance } from "../instances/access.ts";
import { assignmentIssues } from "../instances/assignment-issues.ts";
import { publicIssue } from "../instances/issue-view.ts";
import {
  getProcessInstance,
  listProcessInstances,
  type ProcessInstance,
} from "../instances/repository.ts";
import { startProcessInstance } from "../instances/start-instance.ts";
import { listDispatches } from "../messages/dispatch.ts";
import { readReceipt } from "../messages/receipts.ts";
import type { ModelRegistryConfiguration } from "../models/registry.ts";
import type { TransactionService } from "../persistence/transactions.ts";
import {
  serviceExecutionView,
  serviceIssue,
} from "../services/presentation.ts";
import { listServiceExecutions } from "../services/repository.ts";
import { taskSummary } from "../worklist/presentation.ts";
import { RecipientResolutionError } from "../worklist/recipient.ts";
import { listTasks } from "../worklist/repository.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  pageOf,
  pageQuery,
  problem,
  queryParameter,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import {
  instanceDetailBody,
  instanceSummaryBody,
  processData,
} from "./instance-schema.ts";
import { modelHttpFailure } from "./models.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, httpEffect, httpFailure } from "./problems.ts";
import type { QueryValue, RequestContext } from "./transport.ts";

const versionId = Schema.optionalKey(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
);

const StartRequest = Schema.Struct({
  versionId,
  data: Schema.optionalKey(processData),
});

const StartBody = Schema.Struct({
  versionId,
  // The selected model determines valid data. Keep domain invalid-data
  // responses (422) for invalid values instead of rejecting the envelope.
  data: Schema.optionalKey(Schema.Unknown),
});

const errors = [problem(401), problem(409), problem(503)] as const;

export const instanceGroup = HttpApiGroup.make("instances")
  .add(
    HttpApiEndpoint.post("start", "/api/v1/models/:modelId/instances", {
      params: { modelId: Schema.String },
      payload: StartRequest,
      success: HttpApiSchema.WithHeaders(
        jsonSuccess(instanceSummaryBody, 201),
        {
          location: Schema.String,
        },
      ),
      error: [...errors, problem(404), problem(422)],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Start a process instance",
        description:
          "Requires `process_start`. Supply `versionId` to bind the instance to a particular startable version. Validate `data` against that version’s start data schema. The 201 response and its Location identify the new instance. Each successful start creates an instance. If the outcome is uncertain, reconcile the start before sending another request.",
      }),
    ),
    HttpApiEndpoint.get("list", "/api/v1/instances", {
      query: { ...pageQuery, modelId: queryParameter, status: queryParameter },
      success: jsonSuccess(pageOf(instanceSummaryBody)),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "List visible process instances",
        description:
          "Filter by model ID or by status (active, completed, or failed). Results include only instances visible to the current account.",
      }),
    ),
    HttpApiEndpoint.get("get", "/api/v1/instances/:instanceId", {
      params: { instanceId: Schema.String },
      success: jsonSuccess(instanceDetailBody),
      error: [...errors, problem(404)],
    }).annotate(
      OpenApi.Summary,
      "Get a process instance and its execution history",
    ),
  )
  .middleware(BrowserGuard);

const instanceApi = HttpApi.make(apiIdentifier).add(instanceGroup);

interface InstanceQuery extends PageQuery {
  readonly modelId?: QueryValue;
  readonly status?: QueryValue;
}

function viewOf(instance: ProcessInstance) {
  const { id, modelId, versionId, status, createdAt } = instance;
  return { id, modelId, versionId, status, createdAt };
}

export function startProblem(
  error: Effect.Error<ReturnType<typeof startProcessInstance>> | HttpProblem,
): HttpProblem {
  if (error instanceof RecipientResolutionError)
    return new HttpProblem(422, error.code, error.message);
  if (error instanceof HttpProblem) return error;
  switch (error._tag) {
    case "ProcessStartForbidden":
      return new HttpProblem(
        403,
        "forbidden",
        "Process start permission required",
      );
    case "InvalidStartData":
      return new HttpProblem(
        422,
        "invalid-data",
        error.reason !== undefined && error.elementId !== undefined
          ? `${error.elementId}: ${error.reason}`
          : "Start data does not match the selected model version",
      );
    case "DeadlineOutOfRange":
      return new HttpProblem(
        422,
        "task-deadline-out-of-range",
        "The task deadline is outside the supported UTC range",
      );
    default:
      return modelHttpFailure(error);
  }
}

export function instanceHandlers(
  transactions: TransactionService,
  modelRegistry: ModelRegistryConfiguration,
) {
  const startInstance = browserHandler(
    (
      request: RequestContext<{
        Params: { modelId: string };
        Body: typeof StartBody.Type;
      }>,
    ) =>
      Effect.gen(function* () {
        const { modelId } = request.params;
        const { versionId, data = {} } = request.body ?? {};
        const instance = yield* transactions
          .run((tx) =>
            requireActorEffect(tx, request).pipe(
              Effect.flatMap((actor) =>
                startProcessInstance(
                  tx,
                  actor,
                  {
                    modelId,
                    ...(versionId === undefined ? {} : { versionId }),
                    data,
                  },
                  modelRegistry.availableCapabilities,
                ),
              ),
            ),
          )
          .pipe(Effect.mapError(startProblem));
        return HttpApiSchema.withHeaders({
          body: viewOf(instance),
          headers: { location: `/api/v1/instances/${instance.id}` },
        });
      }),
    { schema: StartBody },
  );

  const list = browserHandler(
    (request: RequestContext<{ Querystring: InstanceQuery }>) =>
      Effect.gen(function* () {
        const { modelId, status } = request.query;
        if (
          modelId !== undefined &&
          (typeof modelId !== "string" ||
            modelId.length === 0 ||
            modelId.length > 128)
        ) {
          return yield* Effect.fail(
            new HttpProblem(
              400,
              "invalid-model-filter",
              "Model ID filter must be a nonempty identifier",
            ),
          );
        }
        if (
          status !== undefined &&
          status !== "active" &&
          status !== "completed" &&
          status !== "failed"
        ) {
          return yield* Effect.fail(
            new HttpProblem(
              400,
              "invalid-status-filter",
              "Instance status must be active, completed or failed",
            ),
          );
        }

        return yield* transactions
          .run((tx) =>
            Effect.gen(function* () {
              const actor = yield* requireActorEffect(tx, request);
              const instances = yield* listProcessInstances(tx);
              const visible: ProcessInstance[] = [];
              for (const instance of instances) {
                if (
                  (modelId === undefined || instance.modelId === modelId) &&
                  (status === undefined || instance.status === status) &&
                  (yield* canReadProcessInstance(tx, actor, instance))
                ) {
                  visible.push(instance);
                }
              }
              const page = yield* httpEffect(() =>
                paginate(
                  JSON.stringify([
                    "instances",
                    modelId ?? null,
                    status ?? null,
                  ]),
                  visible,
                  (instance) => `${instance.createdAt}/${instance.id}`,
                  request.query,
                  "descending",
                ),
              );
              return { ...page, items: page.items.map(viewOf) };
            }),
          )
          .pipe(Effect.mapError(httpFailure));
      }),
  );

  const get = browserHandler(
    (request: RequestContext<{ Params: { instanceId: string } }>) =>
      Effect.gen(function* () {
        return yield* transactions
          .run((tx) =>
            Effect.gen(function* () {
              const actor = yield* requireActorEffect(tx, request);
              const record = yield* getProcessInstance(
                tx,
                request.params.instanceId,
              );
              if (
                record === undefined ||
                !(yield* canReadProcessInstance(tx, actor, record))
              ) {
                return yield* Effect.fail(
                  new HttpProblem(
                    404,
                    "instance-not-found",
                    "Process instance not found",
                  ),
                );
              }
              const executions = yield* listServiceExecutions(tx);
              const services = executions.filter(
                ({ instanceId }) => instanceId === record.id,
              );
              const assignmentProblems = yield* assignmentIssues(tx, record.id);
              const serviceIssues = services.flatMap((execution) => {
                const issue = serviceIssue(execution);
                const currentAttemptId = execution.attempts.at(-1)?.id;
                const represented = assignmentProblems.some(
                  (problem) =>
                    problem.serviceExecutionId === execution.id &&
                    problem.attemptId === currentAttemptId,
                );
                return issue === undefined || represented ? [] : [issue];
              });
              const tasks = yield* listTasks(tx);
              const dispatches = yield* Effect.forEach(
                (yield* listDispatches(tx)).filter(
                  ({ instanceId }) => instanceId === record.id,
                ),
                ({
                  id,
                  messageId,
                  status,
                  attempt,
                  correlation,
                  resolution,
                  receiptId,
                }) =>
                  Effect.gen(function* () {
                    const stored =
                      receiptId === undefined
                        ? undefined
                        : yield* readReceipt(tx, receiptId);
                    return {
                      id,
                      messageId,
                      status,
                      attempt,
                      ...(correlation === undefined ? {} : { correlation }),
                      ...(resolution === undefined ? {} : { resolution }),
                      ...(stored === undefined
                        ? {}
                        : {
                            reply: {
                              status: stored.receipt.status,
                              receivedAt: stored.receipt.receivedAt,
                            },
                          }),
                    };
                  }),
              );
              return {
                ...viewOf(record),
                data: record.data,
                ...(record.modeledErrors === undefined
                  ? {}
                  : { modeledErrors: record.modeledErrors }),
                ...(record.callHistory === undefined
                  ? {}
                  : { callHistory: record.callHistory }),
                ...(record.decisionHistory === undefined
                  ? {}
                  : { decisionHistory: record.decisionHistory }),
                ...(record.reminderHistory === undefined
                  ? {}
                  : { reminderHistory: record.reminderHistory }),
                issues: [
                  ...record.issues,
                  ...serviceIssues,
                  ...assignmentProblems,
                ].map((issue) =>
                  actor.permissions.includes("admin")
                    ? issue
                    : publicIssue(issue),
                ),
                userTasks: tasks
                  .filter(
                    (task) =>
                      task.instanceId === record.id && task.state === "open",
                  )
                  .map((task) => taskSummary(task, actor)),
                serviceTasks: services.map(serviceExecutionView),
                ...(dispatches.length === 0
                  ? {}
                  : { messageDispatches: dispatches }),
              };
            }),
          )
          .pipe(Effect.mapError(httpFailure));
      }),
  );

  return HttpApiBuilder.group(instanceApi, "instances", (handlers) =>
    handlers
      .handleRaw("start", startInstance)
      .handle("list", list)
      .handle("get", get),
  );
}
