import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import { Schema } from "effect";
import {
  type Account,
  findAccountByUsername,
  getActiveAccount,
  profileOf,
  type SessionActor,
} from "../auth/accounts.ts";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import { verifyPassword } from "../auth/password.ts";
import { sessionDurationMs } from "./browser-session.ts";
import { HttpProblem, unauthorized } from "./problems.ts";
import type { RequestContext, Routes } from "./transport.ts";

export interface LoginCredentials {
  username: string;
  password: string;
}

/** Resolve credentials to an existing account and its session version at authentication time. */
export type LoginIdentityProvider = (
  credentials: LoginCredentials,
) => Promise<Omit<SessionActor, "expiresAt"> | undefined>;

function localPasswordProvider(
  persistence: Persistence,
): LoginIdentityProvider {
  return async ({ username, password }) => {
    const account = await persistence.transaction((tx) =>
      findAccountByUsername(tx, username),
    );
    const valid = await verifyPassword(password, account?.passwordHash);
    if (!valid || account === undefined || !account.active) return undefined;
    return { userId: account.id, sessionVersion: account.sessionVersion };
  };
}

export async function requireActor(
  tx: StorageTransaction,
  request: RequestContext,
): Promise<Account> {
  const actor = currentSession(request);
  if (actor === undefined) {
    throw unauthorized();
  }
  const account = await getActiveAccount(tx, actor);
  if (account === undefined) {
    throw unauthorized();
  }
  return account;
}

export function currentSession(
  request: RequestContext,
): SessionActor | undefined {
  const actor = request.session.actor;
  return actor !== undefined && actor.expiresAt > Date.now()
    ? actor
    : undefined;
}

export function registerAuthRoutes(
  app: Routes,
  persistence: Persistence,
  authenticate: LoginIdentityProvider = localPasswordProvider(persistence),
): void {
  app.post<{ Body: LoginCredentials }>(
    "/api/v1/login",
    {
      bodyLimit: 8192,
      requestsPerMinute: 20,
      async preValidation(request) {
        if (
          request.headers["content-type"]
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== "application/json"
        ) {
          throw new HttpProblem(
            415,
            "unsupported-media-type",
            "Login requires a JSON request",
          );
        }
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
    async (request, reply) => {
      const identity = await authenticate(request.body);
      if (identity === undefined) {
        throw new HttpProblem(
          401,
          "invalid-credentials",
          "Invalid username or password",
        );
      }

      const actor: SessionActor = {
        userId: identity.userId,
        sessionVersion: identity.sessionVersion,
        expiresAt: Date.now() + sessionDurationMs,
      };
      const active = await persistence.transaction((tx) =>
        getActiveAccount(tx, actor),
      );
      if (active === undefined) {
        throw new HttpProblem(
          401,
          "invalid-credentials",
          "Invalid username or password",
        );
      }

      request.session.signIn(actor);
      reply.header("Cache-Control", "no-store");
      return profileOf(active);
    },
  );

  app.get("/api/v1/profile", async (request, reply) => {
    const profile = await persistence.transaction(async (tx) =>
      profileOf(await requireActor(tx, request)),
    );
    reply.header("Cache-Control", "no-store");
    return profile;
  });

  app.post("/api/v1/logout", async (request, reply) => {
    await persistence.transaction((tx) => requireActor(tx, request));
    request.session.signOut();
    void reply.code(204).header("Cache-Control", "no-store").send();
  });
}
