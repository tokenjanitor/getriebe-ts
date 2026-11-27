import type { Persistence } from "@getriebe/persistence";
import { Effect, Layer, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";
import { hasInitialized } from "../auth/bootstrap.ts";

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

const api = HttpApi.make("getriebe-health").add(
  HttpApiGroup.make("health").add(
    HttpApiEndpoint.get("ready", "/api/v1/health/ready", {
      success: ready,
      error: unavailable,
    }),
  ),
);

export function healthRoutes(persistence: Persistence) {
  const handlers = HttpApiBuilder.group(api, "health", (group) =>
    group.handle("ready", () =>
      Effect.gen(function* () {
        const initialized = yield* Effect.tryPromise(() =>
          persistence.transaction(hasInitialized),
        ).pipe(Effect.orElseSucceed(() => false));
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
  return HttpApiBuilder.layer(api).pipe(Layer.provide(handlers));
}
