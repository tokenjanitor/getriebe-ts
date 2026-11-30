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
import type {
  StorageFailure,
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import {
  serviceAttemptView,
  serviceExecutionView,
} from "../services/presentation.ts";
import { ServiceRetryRejected } from "../services/repository.ts";
import {
  readableExecution,
  retryServiceExecution,
  ServiceExecutionNotFound,
  ServiceRetryForbidden,
} from "../services/task-operations.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  problem,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import { HttpProblem, httpFailure } from "./problems.ts";
import { ServiceAttemptBody, ServiceExecutionBody } from "./task-schemas.ts";
import type { RequestContext } from "./transport.ts";

interface ExecutionParams {
  readonly executionId: string;
}

const path = "/api/v1/service-tasks/:executionId";
const executionParams = { executionId: Schema.String };
const attemptParams = { ...executionParams, attemptId: Schema.String };

export const serviceTaskGroup = HttpApiGroup.make("serviceTasks")
  .add(
    HttpApiEndpoint.get("get", path, {
      params: executionParams,
      success: jsonSuccess(ServiceExecutionBody),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "Get a Service Task execution"),
    HttpApiEndpoint.get("getAttempt", `${path}/attempts/:attemptId`, {
      params: attemptParams,
      success: jsonSuccess(ServiceAttemptBody),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "Get an exact attempt for a Service Task"),
    HttpApiEndpoint.post("retry", `${path}/attempts`, {
      params: executionParams,
      success: HttpApiSchema.WithHeaders(jsonSuccess(ServiceAttemptBody, 201), {
        location: Schema.String,
      }),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Create another attempt for a Service Task",
        description:
          "Requires `admin`. Acts on the current execution and returns the new attempt’s Location. Completed and faulted attempts are final. If a prior attempt is unknown, check its external outcome before retrying. After a timeout, read the execution and attempt history before sending another request.",
      }),
    ),
  )
  .middleware(BrowserGuard);

const api = HttpApi.make(apiIdentifier).add(serviceTaskGroup);

type ServiceFailure =
  | HttpProblem
  | StorageFailure
  | ServiceExecutionNotFound
  | ServiceRetryForbidden
  | ServiceRetryRejected;

const retryRejectionTitles: Record<ServiceRetryRejected["reason"], string> = {
  "attempt-already-running": "An attempt is already active",
  "service-already-complete": "Service task has completed",
  "service-not-active": "Service task is no longer active",
  "service-awaiting-inputs": "Required service task inputs are not set",
};

function serviceProblem(error: ServiceFailure): HttpProblem {
  if (error instanceof ServiceExecutionNotFound)
    return new HttpProblem(
      404,
      "service-execution-not-found",
      "Service execution not found",
    );
  if (error instanceof ServiceRetryForbidden)
    return new HttpProblem(
      403,
      "forbidden",
      "Administrator permission required",
    );
  if (error instanceof ServiceRetryRejected)
    return new HttpProblem(
      409,
      error.reason,
      retryRejectionTitles[error.reason],
    );
  return httpFailure(error);
}

export function serviceTaskHandlers(transactions: TransactionService) {
  const withActor = <A, E extends ServiceFailure>(
    request: RequestContext,
    run: (tx: StorageTransaction, actor: Account) => Effect.Effect<A, E>,
  ) =>
    transactions
      .run((tx) =>
        requireActorEffect(tx, request).pipe(
          Effect.flatMap((actor) => run(tx, actor)),
        ),
      )
      .pipe(Effect.mapError(serviceProblem));

  return HttpApiBuilder.group(api, "serviceTasks", (group) =>
    group
      .handle(
        "get",
        browserHandler((request: RequestContext<{ Params: ExecutionParams }>) =>
          withActor(request, (tx, actor) =>
            readableExecution(tx, request.params.executionId, actor).pipe(
              Effect.map(({ execution }) => serviceExecutionView(execution)),
            ),
          ),
        ),
      )
      .handle(
        "getAttempt",
        browserHandler(
          (
            request: RequestContext<{
              Params: ExecutionParams & { readonly attemptId: string };
            }>,
          ) =>
            withActor(request, (tx, actor) =>
              Effect.gen(function* () {
                const { execution } = yield* readableExecution(
                  tx,
                  request.params.executionId,
                  actor,
                );
                const attempt = execution.attempts.find(
                  ({ id }) => id === request.params.attemptId,
                );
                if (!attempt)
                  return yield* Effect.fail(
                    new HttpProblem(
                      404,
                      "service-attempt-not-found",
                      "Service attempt not found",
                    ),
                  );
                return serviceAttemptView(
                  attempt,
                  actor.permissions.includes("admin"),
                );
              }),
            ),
        ),
      )
      .handleRaw(
        "retry",
        browserHandler((request: RequestContext<{ Params: ExecutionParams }>) =>
          Effect.gen(function* () {
            if (request.body !== undefined)
              return yield* Effect.fail(
                new HttpProblem(
                  400,
                  "unexpected-body",
                  "This operation takes no request body",
                ),
              );
            const attempt = yield* withActor(request, (tx, actor) =>
              retryServiceExecution(tx, request.params.executionId, actor),
            );
            return HttpApiSchema.withHeaders({
              body: serviceAttemptView(attempt),
              headers: {
                location: [
                  "/api/v1/service-tasks",
                  attempt.executionId,
                  "attempts",
                  attempt.id,
                ].join("/"),
              },
            });
          }),
        ),
      ),
  );
}
