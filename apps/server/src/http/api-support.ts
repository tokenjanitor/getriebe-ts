import { Context, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";
import { HttpApiMiddleware, HttpApiSchema } from "effect/http-api";
import type { BrowserSession } from "./browser-session.ts";
import { HttpProblem } from "./problems.ts";
import {
  type BrowserTransport,
  problemResponse,
  type RequestContext,
  readInput,
} from "./transport.ts";

export const apiIdentifier = "getriebe";

export function jsonSuccess<S extends Schema.Top>(schema: S, status = 200) {
  return schema.pipe(
    HttpApiSchema.status(status),
    HttpApiSchema.asJson({ contentType: "application/json; charset=utf-8" }),
  );
}

export function problemWith<
  const Status extends number,
  const Fields extends Schema.Struct.Fields,
>(status: Status, fields: Fields) {
  return Schema.Struct({
    type: Schema.String,
    title: Schema.String,
    status: Schema.Literal(status),
    ...fields,
  }).pipe(
    HttpApiSchema.status(status),
    HttpApiSchema.asJson({ contentType: "application/problem+json" }),
  );
}

export function problem<const Status extends number>(status: Status) {
  return problemWith(status, {});
}

export const queryParameter = Schema.optional(Schema.String);

export const pageQuery = {
  limit: Schema.optional(
    Schema.String.annotate({
      description:
        "Maximum items per page. An integer from 1 to 100. Defaults to 25.",
    }),
  ),
  cursor: Schema.optional(
    Schema.String.annotate({
      description:
        "Opaque nextCursor from the previous page. Keep the same filters when continuing the list.",
    }),
  ),
};

export function pageOf<S extends Schema.Top>(item: S) {
  return Schema.Struct({
    items: Schema.Array(item),
    nextCursor: Schema.optionalKey(Schema.String),
  });
}

class BrowserRequest extends Context.Service<
  BrowserRequest,
  {
    readonly session: BrowserSession;
    readonly query: Context.Service.Shape<
      typeof HttpServerRequest.ParsedSearchParams
    >;
    readonly reject: (error: HttpProblem) => ReturnType<typeof problemResponse>;
  }
>()("getriebe/server/HttpApiBrowserRequest") {}

export class BrowserGuard extends HttpApiMiddleware.Service<
  BrowserGuard,
  { provides: BrowserRequest }
>()("getriebe/server/HttpApiBrowserGuard", {
  error: [problem(400), problem(403), problem(413), problem(415), problem(500)],
}) {}

export function browserGuard(browser: BrowserTransport) {
  return Layer.succeed(BrowserGuard, (handler) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* restore(browser.open(request));
        const query = yield* HttpServerRequest.ParsedSearchParams;
        // HttpApi decodes before authorization. Give its scalar schema only
        // single values and let the application reject repetitions afterward.
        const scalarQuery = Object.fromEntries(
          Object.entries(query).filter(
            ([, value]) => typeof value === "string",
          ),
        );
        let rejected = false;
        const response = yield* handler.pipe(
          Effect.provideService(BrowserRequest, {
            session,
            query,
            reject: (error) => {
              rejected = true;
              return problemResponse(error);
            },
          }),
          Effect.provideService(
            HttpServerRequest.ParsedSearchParams,
            scalarQuery,
          ),
        );
        return rejected ? response : yield* browser.finish(request, response);
      }).pipe(
        Effect.catchIf(
          (error) => error instanceof HttpProblem,
          (error) => Effect.succeed(problemResponse(error)),
        ),
      ),
    ),
  );
}

interface Input {
  readonly Params?: unknown;
  readonly Querystring?: unknown;
  readonly Body?: unknown;
}

interface RequestOptions<G extends Input> {
  readonly bodyLimit?: number;
  readonly input?: "xml" | "model";
  readonly schema?: Schema.ConstraintDecoder<G["Body"]>;
}

/**
 * Decode bounded bodies and keep the existing problem codes and authorization
 * order. HttpApi still owns response encoding and the generated client.
 */
export function browserHandler<G extends Input, A, R = never>(
  handle: (request: RequestContext<G>) => Effect.Effect<A, HttpProblem, R>,
  options: RequestOptions<G> = {},
) {
  const decode =
    options.schema &&
    Schema.decodeUnknownEffect(options.schema, {
      onExcessProperty: "error",
    });

  return ({
    request,
  }: {
    readonly request: HttpServerRequest.HttpServerRequest;
  }) =>
    Effect.gen(function* () {
      const { session, query, reject } = yield* BrowserRequest;
      const result = yield* Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const raw = yield* readInput(
          request,
          options.bodyLimit ?? 1_000_000,
          options.input,
        ).pipe(Effect.interruptible);
        const body =
          decode === undefined
            ? raw
            : yield* decode(raw).pipe(
                Effect.mapError(
                  () =>
                    new HttpProblem(400, "invalid-request", "Invalid request"),
                ),
              );
        return yield* handle({
          params,
          query,
          body,
          headers: request.headers,
          session,
        } as RequestContext<G>);
      }).pipe(Effect.catch((error) => Effect.sync(() => reject(error))));
      return result;
    });
}
