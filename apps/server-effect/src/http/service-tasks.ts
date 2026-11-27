import type { StorageTransaction } from "@getriebe/persistence";
import { Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import type {
  StorageFailure,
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
import type { RequestContext, Routes } from "./transport.ts";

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
  app.get<{ Params: ExecutionParams }>(path, (request, reply) =>
    withActor(request, (tx, actor) =>
      readableExecution(tx, request.params.executionId, actor).pipe(
        Effect.map(({ execution }) => {
          reply.header("Cache-Control", "no-store");
          return serviceExecutionView(execution);
        }),
      ),
    ),
  );

  app.get<{ Params: ExecutionParams & { readonly attemptId: string } }>(
    `${path}/attempts/:attemptId`,
    (request, reply) =>
      withActor(request, (tx, actor) =>
        Effect.gen(function* () {
          reply.header("Cache-Control", "no-store");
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
  );

  app.post<{ Params: ExecutionParams }>(`${path}/attempts`, (request, reply) =>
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
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .header(
          "Location",
          [
            "/api/v1/service-tasks",
            attempt.executionId,
            "attempts",
            attempt.id,
          ].join("/"),
        )
        .send(serviceAttemptView(attempt));
    }),
  );
}
