import { Effect } from "effect";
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
import { requireActorEffect } from "./auth.ts";
import { HttpProblem, httpFailure } from "./problems.ts";
import { jsonResponse, type RequestContext, type Routes } from "./transport.ts";

interface ExecutionParams {
  readonly executionId: string;
}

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

export function registerServiceTaskRoutes(
  app: Routes,
  transactions: TransactionService,
): void {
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

  const path = "/api/v1/service-tasks/:executionId";
  app.get<{ Params: ExecutionParams }>(path, (request) =>
    withActor(request, (tx, actor) =>
      readableExecution(tx, request.params.executionId, actor).pipe(
        Effect.map(({ execution }) => serviceExecutionView(execution)),
      ),
    ).pipe(Effect.flatMap(jsonResponse)),
  );

  app.get<{ Params: ExecutionParams & { readonly attemptId: string } }>(
    `${path}/attempts/:attemptId`,
    (request) =>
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
      ).pipe(Effect.flatMap(jsonResponse)),
  );

  app.post<{ Params: ExecutionParams }>(`${path}/attempts`, (request) =>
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
      return yield* jsonResponse(serviceAttemptView(attempt), {
        status: 201,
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
  );
}
