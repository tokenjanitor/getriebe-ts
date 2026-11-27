import { Effect, Schema } from "effect";
import { canReadProcessInstance } from "../instances/access.ts";
import { assignmentIssues } from "../instances/assignment-issues.ts";
import { publicIssue } from "../instances/issue-view.ts";
import {
  getProcessInstance,
  listProcessInstances,
  type ProcessInstance,
} from "../instances/repository.ts";
import { startProcessInstance } from "../instances/start-instance.ts";
import type { ModelRegistryConfiguration } from "../models/registry.ts";
import {
  storageOperation,
  type TransactionService,
} from "../persistence/transactions.ts";
import {
  serviceExecutionView,
  serviceIssue,
} from "../services/presentation.ts";
import { listServiceExecutions } from "../services/repository.ts";
import { taskSummary } from "../worklist/presentation.ts";
import { RecipientResolutionError } from "../worklist/recipient.ts";
import { listTasks } from "../worklist/repository.ts";
import { requireActorEffect } from "./auth.ts";
import { modelHttpFailure } from "./models.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, httpEffect, httpFailure } from "./problems.ts";
import type { Routes } from "./transport.ts";

const StartRequest = Schema.Struct({
  versionId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  ),
  data: Schema.optionalKey(Schema.Unknown),
});

interface InstanceQuery extends PageQuery {
  readonly modelId?: string;
  readonly status?: string;
}

function viewOf(instance: ProcessInstance) {
  const { id, modelId, versionId, status, createdAt } = instance;
  return { id, modelId, versionId, status, createdAt };
}

function startProblem(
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
        "Start data does not match the selected model version",
      );
    default:
      return modelHttpFailure(error);
  }
}

export function registerInstanceRoutes(
  app: Routes,
  transactions: TransactionService,
  modelRegistry: ModelRegistryConfiguration,
): void {
  app.post<{ Params: { modelId: string }; Body: typeof StartRequest.Type }>(
    "/api/v1/models/:modelId/instances",
    { schema: StartRequest },
    (request, reply) =>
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
        return reply
          .code(201)
          .header("Cache-Control", "no-store")
          .header("Location", `/api/v1/instances/${instance.id}`)
          .send(viewOf(instance));
      }),
  );

  app.get<{ Querystring: InstanceQuery }>(
    "/api/v1/instances",
    (request, reply) =>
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
          status !== "completed"
        ) {
          return yield* Effect.fail(
            new HttpProblem(
              400,
              "invalid-status-filter",
              "Instance status must be active or completed",
            ),
          );
        }
        reply.header("Cache-Control", "no-store");

        return yield* transactions
          .run((tx) =>
            Effect.gen(function* () {
              const actor = yield* requireActorEffect(tx, request);
              const instances = yield* storageOperation(() =>
                listProcessInstances(tx),
              );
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

  app.get<{ Params: { instanceId: string } }>(
    "/api/v1/instances/:instanceId",
    (request, reply) =>
      Effect.gen(function* () {
        reply.header("Cache-Control", "no-store");
        return yield* transactions
          .run((tx) =>
            Effect.gen(function* () {
              const actor = yield* requireActorEffect(tx, request);
              const record = yield* storageOperation(() =>
                getProcessInstance(tx, request.params.instanceId),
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
              const executions = yield* storageOperation(() =>
                listServiceExecutions(tx),
              );
              const services = executions.filter(
                ({ instanceId }) => instanceId === record.id,
              );
              const assignmentProblems = yield* storageOperation(() =>
                assignmentIssues(tx, record.id),
              );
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
              const tasks = yield* storageOperation(() => listTasks(tx));
              return {
                ...viewOf(record),
                data: record.data,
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
              };
            }),
          )
          .pipe(Effect.mapError(httpFailure));
      }),
  );
}
