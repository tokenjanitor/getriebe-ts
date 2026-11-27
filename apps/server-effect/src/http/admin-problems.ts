import { Effect } from "effect";
import type { TransactionService } from "../persistence/transactions.ts";
import { listProblems } from "../services/problem-query.ts";
import { requireActorEffect } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, httpEffect, httpFailure } from "./problems.ts";
import type { Routes } from "./transport.ts";

export function registerAdminProblemRoutes(
  app: Routes,
  transactions: TransactionService,
): void {
  app.get<{ Querystring: PageQuery }>(
    "/api/v1/admin/problems",
    (request, reply) =>
      transactions
        .run((tx) =>
          Effect.gen(function* () {
            reply.header("Cache-Control", "no-store");
            const actor = yield* requireActorEffect(tx, request);
            if (!actor.permissions.includes("admin"))
              return yield* Effect.fail(
                new HttpProblem(
                  403,
                  "forbidden",
                  "Administrator permission required",
                ),
              );

            const items = yield* listProblems(tx);
            return yield* httpEffect(() =>
              paginate(
                "admin-problems",
                items,
                (item) => item.id,
                request.query,
              ),
            );
          }),
        )
        .pipe(Effect.mapError(httpFailure)),
  );
}
