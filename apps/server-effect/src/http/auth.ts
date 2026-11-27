import type { StorageTransaction } from "@getriebe/persistence";
import { Effect, Schema } from "effect";
import { profileOf } from "../auth/accounts.ts";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import {
  type LoginCredentials,
  type LoginIdentityProvider,
  makeLogin,
  resolveActor,
} from "../auth/identity.ts";
import type { TransactionService } from "../persistence/transactions.ts";
import { sessionDurationMs } from "./browser-session.ts";
import {
  HttpProblem,
  httpFailure,
  toProblem,
  unauthorized,
} from "./problems.ts";
import type { RequestContext, Routes } from "./transport.ts";

export type { LoginCredentials, LoginIdentityProvider };

export function requireActorEffect(
  tx: StorageTransaction,
  request: RequestContext,
) {
  return Effect.suspend(() => resolveActor(tx, request.session.actor)).pipe(
    Effect.mapError((error) =>
      error._tag === "SessionNotAuthenticated" ? unauthorized() : error,
    ),
  );
}

export function registerAuthRoutes(
  app: Routes,
  transactions: TransactionService,
  authenticate?: LoginIdentityProvider,
): void {
  const login = makeLogin(transactions, sessionDurationMs, authenticate);
  app.post<{ Body: LoginCredentials }>(
    "/api/v1/login",
    {
      bodyLimit: 8192,
      requestsPerMinute: 20,
      preValidation(request) {
        return request.headers["content-type"]
          ?.split(";")[0]
          ?.trim()
          .toLowerCase() === "application/json"
          ? Effect.void
          : Effect.fail(
              new HttpProblem(
                415,
                "unsupported-media-type",
                "Login requires a JSON request",
              ),
            );
      },
      schema: Schema.Struct({
        username: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(maxUsernameLength),
        ),
        password: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(maxPasswordLength),
        ),
      }),
    },
    (request, reply) =>
      login(request.body).pipe(
        Effect.mapError((error) => {
          switch (error._tag) {
            case "InvalidLogin":
              return new HttpProblem(
                401,
                "invalid-credentials",
                "Invalid username or password",
              );
            case "PasswordFailure":
            case "IdentityProviderFailure":
              return toProblem(error.cause);
            default:
              return httpFailure(error);
          }
        }),
        Effect.map(({ actor, active }) => {
          request.session.signIn(actor);
          reply.header("Cache-Control", "no-store");
          return profileOf(active);
        }),
      ),
  );

  app.get("/api/v1/profile", (request, reply) =>
    transactions
      .run((tx) => requireActorEffect(tx, request))
      .pipe(
        Effect.mapError(httpFailure),
        Effect.map((account) => {
          reply.header("Cache-Control", "no-store");
          return profileOf(account);
        }),
      ),
  );

  app.post("/api/v1/logout", (request, reply) =>
    transactions
      .run((tx) => requireActorEffect(tx, request))
      .pipe(
        Effect.mapError(httpFailure),
        Effect.map(() => {
          request.session.signOut();
          return reply.code(204).header("Cache-Control", "no-store").send();
        }),
      ),
  );
}
