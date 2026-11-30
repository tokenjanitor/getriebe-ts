import { Context, Effect, Layer, Schema } from "effect";
import { Cookies, HttpServerRequest } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import { profileOf } from "../auth/accounts.ts";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import {
  type LoginCredentials,
  type LoginIdentityProvider,
  makeLogin,
  resolveActor,
} from "../auth/identity.ts";
import type {
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import { apiIdentifier } from "./api-support.ts";
import { type BrowserSession, sessionDurationMs } from "./browser-session.ts";
import {
  HttpProblem,
  httpFailure,
  problemDetails,
  toProblem,
  unauthorized,
} from "./problems.ts";
import {
  type BrowserTransport,
  type RequestContext,
  readInput,
} from "./transport.ts";

export type { LoginCredentials, LoginIdentityProvider };

export function requireActorEffect(
  tx: StorageTransaction,
  request: Pick<RequestContext, "session">,
) {
  return Effect.suspend(() => resolveActor(tx, request.session.actor)).pipe(
    Effect.mapError((error) =>
      error._tag === "SessionNotAuthenticated" ? unauthorized() : error,
    ),
  );
}

const cacheControl = { "cache-control": Schema.Literal("no-store") };
const noStore = { "cache-control": "no-store" } as const;
export const cookieHeader = "set-cookie";
const cookieHeaders = (cookie: Cookies.Cookie) => ({
  ...noStore,
  [cookieHeader]: Cookies.serializeCookie(cookie),
});

const profile = Schema.Struct({
  user: Schema.Struct({
    id: Schema.String,
    username: Schema.String,
    displayName: Schema.String,
  }),
  roles: Schema.Array(Schema.String),
  permissions: Schema.Array(
    Schema.Literals(["admin", "model_manage", "process_start"]),
  ),
});
const credentials = Schema.Struct({
  username: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxUsernameLength),
  ),
  password: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxPasswordLength),
  ),
});
const decodeCredentials = Schema.decodeUnknownEffect(credentials, {
  onExcessProperty: "error",
});

const statuses = [400, 401, 403, 409, 413, 415, 422, 429, 500, 503] as const;
const httpError = <const Status extends number>(status: Status) =>
  Schema.Struct({
    type: Schema.String,
    title: Schema.String,
    status: Schema.Literal(status),
  }).pipe(
    HttpApiSchema.status(status),
    HttpApiSchema.asJson({ contentType: "application/problem+json" }),
  );

const errors = statuses.map(httpError);
function authProblem(error: HttpProblem) {
  const status = statuses.find((status) => status === error.status);
  if (status === undefined)
    return {
      ...problemDetails(500, "internal-error", "Internal server error"),
      status: 500 as const,
    };
  return { ...problemDetails(status, error.kind, error.message), status };
}

class BrowserRequest extends Context.Service<
  BrowserRequest,
  {
    readonly session: BrowserSession;
    readonly body: unknown;
  }
>()("getriebe/BrowserRequest") {}

class BrowserGuard extends HttpApiMiddleware.Service<
  BrowserGuard,
  {
    provides: BrowserRequest;
  }
>()("getriebe/BrowserGuard", { error: errors }) {}

export const browserSessionGroup = HttpApiGroup.make("session")
  .add(
    HttpApiEndpoint.get("csrf", "/api/v1/session/csrf", {
      success: HttpApiSchema.WithHeaders(
        Schema.Struct({ csrfToken: Schema.String }),
        {
          ...cacheControl,
          [cookieHeader]: Schema.optionalKey(
            Schema.String.annotate({
              description: "Signed session cookie when establishing a session.",
            }),
          ),
        },
      ),
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Get a CSRF token",
        description:
          "Use the token with its session cookie. A request without a valid session establishes an anonymous session. Fetch a fresh token after login rotates the session.",
      }),
    ),
    HttpApiEndpoint.post("login", "/api/v1/login", {
      payload: credentials,
      success: HttpApiSchema.WithHeaders(profile, {
        ...cacheControl,
        [cookieHeader]: Schema.optionalKey(
          Schema.String.annotate({
            description: "Rotated signed session cookie.",
          }),
        ),
      }),
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Sign in and rotate the session",
        description:
          "Send the anonymous session cookie and its CSRF token with the credentials. Save the new cookie from the response, then fetch its CSRF token before another write.",
      }),
    ),
    HttpApiEndpoint.get("profile", "/api/v1/profile", {
      success: HttpApiSchema.WithHeaders(profile, cacheControl),
    }).annotate(OpenApi.Summary, "Get the current account profile"),
    HttpApiEndpoint.post("logout", "/api/v1/logout", {
      success: HttpApiSchema.WithHeaders(HttpApiSchema.NoContent, {
        ...cacheControl,
        [cookieHeader]: Schema.optionalKey(
          Schema.String.annotate({
            description: "Clears the revoked session cookie.",
          }),
        ),
      }),
    }).annotate(OpenApi.Summary, "Sign out and revoke the current session"),
  )
  .middleware(BrowserGuard);

const browserSessionApi = HttpApi.make(apiIdentifier).add(browserSessionGroup);

function browserGuard(browser: BrowserTransport) {
  return Layer.succeed(BrowserGuard, (handler, { endpoint }) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const login = endpoint.identifier === "login";
      const requestsPerMinute = login
        ? 20
        : endpoint.identifier === "csrf"
          ? 60
          : undefined;
      const session = yield* browser
        .open(request, {
          login,
          ...(requestsPerMinute === undefined
            ? {}
            : {
                requestsPerMinute,
                rateKey: endpoint.path,
              }),
        })
        .pipe(Effect.mapError(authProblem));

      const body = yield* readInput(request, login ? 8192 : 1_000_000).pipe(
        Effect.mapError(authProblem),
      );
      if (
        login &&
        request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
          "application/json"
      )
        return yield* Effect.fail(
          authProblem(
            new HttpProblem(
              415,
              "unsupported-media-type",
              "Login requires a JSON request",
            ),
          ),
        );

      // Preserve an interruptible input read and an uninterruptible
      // session/database operation together with response finalization.
      return yield* handler.pipe(
        Effect.provideService(BrowserRequest, { session, body }),
        Effect.flatMap((response) => browser.finish(request, response)),
        Effect.uninterruptible,
      );
    }),
  );
}

export function authHandlers(
  transactions: TransactionService,
  browser: BrowserTransport,
  authenticate?: LoginIdentityProvider,
) {
  const login = makeLogin(transactions, sessionDurationMs, authenticate);
  const handlers = HttpApiBuilder.group(browserSessionApi, "session", (group) =>
    group
      .handle("csrf", () =>
        Effect.gen(function* () {
          const { session } = yield* BrowserRequest;
          const csrfToken = session.csrf();
          return HttpApiSchema.withHeaders({
            body: { csrfToken },
            headers:
              session.cookie === undefined
                ? noStore
                : cookieHeaders(session.cookie),
          });
        }),
      )
      .handleRaw("login", () =>
        Effect.gen(function* () {
          const { session, body } = yield* BrowserRequest;
          const request = yield* decodeCredentials(body).pipe(
            Effect.mapError(() =>
              authProblem(
                new HttpProblem(400, "invalid-request", "Invalid request"),
              ),
            ),
          );
          const { actor, active } = yield* login(request).pipe(
            Effect.mapError((error) => {
              switch (error._tag) {
                case "InvalidLogin":
                  return authProblem(
                    new HttpProblem(
                      401,
                      "invalid-credentials",
                      "Invalid username or password",
                    ),
                  );
                case "PasswordFailure":
                case "IdentityProviderFailure":
                  return authProblem(toProblem(error.cause));
                default:
                  return authProblem(httpFailure(error));
              }
            }),
          );
          return HttpApiSchema.withHeaders({
            body: profileOf(active),
            headers: cookieHeaders(session.signIn(actor)),
          });
        }),
      )
      .handle("profile", () =>
        Effect.gen(function* () {
          const { session } = yield* BrowserRequest;
          const account = yield* transactions
            .run((tx) => requireActorEffect(tx, { session }))
            .pipe(Effect.mapError((error) => authProblem(httpFailure(error))));
          return HttpApiSchema.withHeaders({
            body: profileOf(account),
            headers: noStore,
          });
        }),
      )
      .handle("logout", () =>
        Effect.gen(function* () {
          const { session } = yield* BrowserRequest;
          yield* transactions
            .run((tx) => requireActorEffect(tx, { session }))
            .pipe(Effect.mapError((error) => authProblem(httpFailure(error))));
          return HttpApiSchema.withHeaders({
            body: undefined,
            headers: cookieHeaders(session.signOut()),
          });
        }),
      ),
  ).pipe(Layer.provide(browserGuard(browser)));
  return handlers;
}
