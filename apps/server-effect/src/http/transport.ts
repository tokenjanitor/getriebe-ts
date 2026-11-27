import {
  ByteSize,
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import {
  Cookies,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { RateLimiter } from "effect/persistence";
import {
  type BrowserSession,
  browserSessions,
  cookieName,
  verifyBrowserWrite,
} from "./browser-session.ts";
import {
  HttpProblem,
  httpEffect,
  problemDetails,
  toProblem,
} from "./problems.ts";

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

interface Input {
  readonly Params?: unknown;
  readonly Querystring?: unknown;
  readonly Body?: unknown;
}

export interface RequestContext<G extends Input = Input> {
  readonly params: G["Params"];
  readonly query: G["Querystring"];
  readonly body: G["Body"];
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly session: BrowserSession;
}

export function jsonResponse(
  body: unknown,
  options?: HttpServerResponse.Options.WithContentType,
): Effect.Effect<HttpServerResponse.HttpServerResponse> {
  return HttpServerResponse.json(body, {
    contentType: "application/json; charset=utf-8",
    ...options,
  }).pipe(Effect.orDie);
}

type Handler<G extends Input> = (
  request: RequestContext<G>,
) => Effect.Effect<HttpServerResponse.HttpServerResponse, HttpProblem>;

interface RouteOptions<G extends Input> {
  readonly bodyLimit?: number;
  readonly input?: "xml";
  readonly schema?: Schema.ConstraintDecoder<G["Body"]>;
}

interface Register {
  <G extends Input>(path: HttpRouter.PathInput, handler: Handler<G>): void;
  <G extends Input>(
    path: HttpRouter.PathInput,
    options: RouteOptions<G>,
    handler: Handler<G>,
  ): void;
}

class CurrentBrowserSession extends Context.Service<
  CurrentBrowserSession,
  BrowserSession
>()("getriebe/server-effect/CurrentBrowserSession") {}

type HttpRoute = HttpRouter.Route<
  HttpProblem,
  HttpRouter.Provided | CurrentBrowserSession
>;

export interface BrowserTransport {
  open(
    request: HttpServerRequest.HttpServerRequest,
    options?: {
      readonly login?: boolean;
      readonly requestsPerMinute?: number;
      readonly rateKey?: string;
    },
  ): Effect.Effect<BrowserSession, HttpProblem>;

  finish(
    request: HttpServerRequest.HttpServerRequest,
    response: HttpServerResponse.HttpServerResponse,
    session: BrowserSession,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse>;
}

export const makeRoutes = Effect.fn("Http.makeRoutes")(function* (
  secure: boolean,
  wake: Effect.Effect<void>,
) {
  const clock = yield* Clock.Clock;
  const sessions = browserSessions(secure, () =>
    clock.currentTimeMillisUnsafe(),
  );
  const rateLimits = yield* Layer.build(
    RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory)),
  );
  const limiter = Context.get(rateLimits, RateLimiter.RateLimiter);
  const browser: BrowserTransport = {
    open: (request, options) =>
      Effect.gen(function* () {
        const session = sessions.open(request.cookies[cookieName]);
        yield* httpEffect(() =>
          verifyBrowserWrite(
            request.method,
            options?.login ?? false,
            request.headers,
            requestOrigin(request, secure),
            session,
          ),
        );
        if (options?.requestsPerMinute !== undefined) {
          const peer = Option.getOrElse(request.peerAddress, () => "unknown");
          yield* limiter
            .consume({
              algorithm: "fixed-window",
              onExceeded: "fail",
              key: JSON.stringify([options.rateKey ?? request.url, peer]),
              limit: options.requestsPerMinute,
              window: "1 minute",
            })
            .pipe(
              Effect.catch((error) =>
                error.reason._tag === "RateLimitExceeded"
                  ? Effect.fail(
                      new HttpProblem(
                        429,
                        "too-many-requests",
                        "Too many requests",
                      ),
                    )
                  : Effect.die(error),
              ),
            );
        }
        return session;
      }),
    finish: (request, response, session) =>
      Effect.gen(function* () {
        if (
          request.method === "POST" &&
          response.status >= 200 &&
          response.status < 400
        )
          yield* wake;
        const withCache = HttpServerResponse.setHeader(
          response,
          "Cache-Control",
          "no-store",
        );
        const cookie = session.cookie;
        return cookie === undefined
          ? withCache
          : HttpServerResponse.replaceCookies(
              withCache,
              Cookies.setCookie(withCache.cookies, cookie),
            );
      }),
  };
  return new Routes(browser);
});

function invalidRequest(): HttpProblem {
  return new HttpProblem(400, "invalid-request", "Invalid request");
}

function oversized(): HttpProblem {
  return new HttpProblem(413, "payload-too-large", "Request body is too large");
}

function mediaType(
  request: HttpServerRequest.HttpServerRequest,
): string | undefined {
  return request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
}

function lastForwardedValue(value: string | undefined): string | undefined {
  return value?.slice(value.lastIndexOf(",") + 1).trim();
}

function requestOrigin(
  request: HttpServerRequest.HttpServerRequest,
  trustProxy: boolean,
) {
  const peer = Option.getOrUndefined(request.peerAddress);
  const trusted =
    trustProxy &&
    (peer === "::1" || peer === "127.0.0.1" || peer === "::ffff:127.0.0.1");
  const protocol = trusted
    ? (lastForwardedValue(request.headers["x-forwarded-proto"]) ?? "http")
    : "http";
  const host = trusted
    ? (lastForwardedValue(request.headers["x-forwarded-host"]) ??
      request.headers.host)
    : request.headers.host;
  if (host === undefined || (protocol !== "https" && protocol !== "http"))
    return undefined;
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return undefined;
  }
}

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

export function readInput(
  request: HttpServerRequest.HttpServerRequest,
  limit: number,
  input?: "xml",
) {
  return Effect.gen(function* () {
    if (request.method === "GET" || request.method === "HEAD") return undefined;
    if (Number(request.headers["content-length"]) > limit)
      return yield* Effect.fail(oversized());
    const data = yield* request.arrayBuffer.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(limit),
      ),
      Effect.mapError((error) =>
        error.reason instanceof HttpServerError.RequestParseError &&
        error.reason.reason === "BodyTooLarge"
          ? oversized()
          : invalidRequest(),
      ),
    );
    if (input === "xml" && mediaType(request) !== "application/xml") {
      return yield* Effect.fail(
        new HttpProblem(
          415,
          "unsupported-media-type",
          "BPMN submission requires application/xml",
        ),
      );
    }
    if (data.byteLength === 0) return undefined;
    if (input !== "xml" && mediaType(request) !== "application/json") {
      return yield* Effect.fail(
        new HttpProblem(
          415,
          "unsupported-media-type",
          "Unsupported request media type",
        ),
      );
    }
    const text = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(data),
      catch: () =>
        input === "xml"
          ? new HttpProblem(400, "invalid-xml", "BPMN XML must be UTF-8")
          : invalidRequest(),
    });
    return input === "xml"
      ? text
      : yield* decodeJson(text).pipe(Effect.mapError(invalidRequest));
  });
}

export function problemResponse(
  error: HttpProblem,
): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    problemDetails(error.status, error.kind, error.message),
    {
      status: error.status,
      contentType: "application/problem+json",
    },
  );
}

export class Routes {
  readonly #routes: HttpRoute[] = [];
  readonly browser: BrowserTransport;
  readonly get: Register = this.#register("GET");
  readonly post: Register = this.#register("POST");
  readonly patch: Register = this.#register("PATCH");
  readonly put: Register = this.#register("PUT");
  readonly delete: Register = this.#register("DELETE");

  constructor(browser: BrowserTransport) {
    this.browser = browser;
  }

  get layer() {
    const browser = this.browser;
    const sessionMiddleware = HttpRouter.middleware<{
      provides: CurrentBrowserSession;
      handles: HttpProblem;
    }>()((next) =>
      Effect.gen(function* () {
        const incoming = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* browser.open(incoming);
        return yield* next.pipe(
          Effect.provideService(CurrentBrowserSession, session),
        );
      }).pipe(
        Effect.catchIf(
          (error) => error instanceof HttpProblem,
          (error) => Effect.succeed(problemResponse(error)),
        ),
        Effect.catchDefect((defect) =>
          Effect.succeed(problemResponse(toProblem(defect))),
        ),
      ),
    ).layer;
    return HttpRouter.addAll(this.#routes).pipe(
      Layer.provide(sessionMiddleware),
    );
  }

  #register(method: Method): Register {
    return <G extends Input>(
      path: HttpRouter.PathInput,
      optionsOrHandler: RouteOptions<G> | Handler<G>,
      explicitHandler?: Handler<G>,
    ) => {
      const options =
        typeof optionsOrHandler === "function" ? {} : optionsOrHandler;
      const handler =
        typeof optionsOrHandler === "function"
          ? optionsOrHandler
          : explicitHandler;
      if (handler === undefined) throw new TypeError("Missing route handler");
      this.#add(method, path, options, handler);
    };
  }

  #add<G extends Input>(
    method: Method,
    path: HttpRouter.PathInput,
    options: RouteOptions<G>,
    handler: Handler<G>,
  ): void {
    const decode =
      options.schema &&
      Schema.decodeUnknownEffect(options.schema, {
        onExcessProperty: "error",
      });
    const run = (incoming: HttpServerRequest.HttpServerRequest) =>
      Effect.gen({ self: this }, function* () {
        const params = yield* HttpRouter.params;
        const query = yield* HttpServerRequest.ParsedSearchParams;
        const session = yield* CurrentBrowserSession;
        const raw = yield* readInput(
          incoming,
          options.bodyLimit ?? 1_000_000,
          options.input,
        );
        const body =
          decode === undefined
            ? raw
            : yield* decode(raw).pipe(Effect.mapError(invalidRequest));
        const request = {
          params,
          query,
          body,
          headers: incoming.headers,
          session,
        } as RequestContext<G>;
        // Uploads can be interrupted before the handler starts.
        return yield* Effect.uninterruptible(
          Effect.gen({ self: this }, function* () {
            const response = yield* handler(request);
            return yield* this.browser.finish(incoming, response, session);
          }),
        );
      });
    this.#routes.push(HttpRouter.route(method, path, run));
  }
}
