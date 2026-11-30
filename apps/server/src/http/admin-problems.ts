import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  OpenApi,
} from "effect/http-api";
import type { TransactionService } from "../persistence/transactions.ts";
import { listProblems } from "../services/problem-query.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  pageOf,
  pageQuery,
  problem,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import { modeledErrorBody, publicIssueFields } from "./instance-schema.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, httpEffect, httpFailure } from "./problems.ts";
import type { RequestContext } from "./transport.ts";

const summary = Schema.Struct({
  id: Schema.String,
  instanceId: Schema.String,
  modelId: Schema.String,
  versionId: Schema.String,
  ...publicIssueFields,
  modeledError: Schema.optionalKey(modeledErrorBody),
});

export const adminProblemGroup = HttpApiGroup.make("adminProblems")
  .add(
    HttpApiEndpoint.get("listProblems", "/api/v1/admin/problems", {
      query: pageQuery,
      success: jsonSuccess(pageOf(summary)),
      error: [problem(401), problem(409), problem(503)],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "List open workflow problems",
        description:
          "Requires `admin`. Returns operational problem summaries without private process values.",
      }),
    ),
  )
  .middleware(BrowserGuard);

const api = HttpApi.make(apiIdentifier).add(adminProblemGroup);

export function adminProblemHandlers(transactions: TransactionService) {
  return HttpApiBuilder.group(api, "adminProblems", (group) =>
    group.handle(
      "listProblems",
      browserHandler((request: RequestContext<{ Querystring: PageQuery }>) =>
        transactions
          .run((tx) =>
            Effect.gen(function* () {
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
      ),
    ),
  );
}
