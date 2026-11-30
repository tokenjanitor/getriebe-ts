import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import { hasInitialized } from "../auth/bootstrap.ts";
import type { TransactionService } from "../persistence/transactions.ts";
import { apiIdentifier } from "./api-support.ts";

const noStore = { "cache-control": Schema.Literal("no-store") };
const ready = HttpApiSchema.WithHeaders(
  Schema.Struct({ ready: Schema.Literal(true) }),
  noStore,
);
const unavailable = HttpApiSchema.WithHeaders(
  Schema.Struct({ ready: Schema.Literal(false) }).pipe(
    HttpApiSchema.status(503),
  ),
  noStore,
);

export const healthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("ready", "/api/v1/health/ready", {
    success: ready,
    error: unavailable,
  }).annotateMerge(
    OpenApi.annotations({
      summary: "Check server readiness",
      description:
        "Public probe. Returns 200 when storage is ready and 503 with ready set to false otherwise.",
    }),
  ),
);

const api = HttpApi.make(apiIdentifier).add(healthGroup);

export function healthHandlers(transactions: TransactionService) {
  return HttpApiBuilder.group(api, "health", (group) =>
    group.handle("ready", () =>
      Effect.gen(function* () {
        const initialized = yield* transactions
          .run(hasInitialized)
          .pipe(Effect.orElseSucceed(() => false));
        const headers = { "cache-control": "no-store" } as const;
        if (!initialized) {
          return yield* Effect.fail(
            HttpApiSchema.withHeaders({
              body: { ready: false } as const,
              headers,
            }),
          );
        }
        return HttpApiSchema.withHeaders({
          body: { ready: true } as const,
          headers,
        });
      }),
    ),
  );
}
