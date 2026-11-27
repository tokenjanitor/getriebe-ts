import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type Account,
  findAccountByUsername,
  getActiveAccount,
  profileOf,
  type SessionActor,
} from "../auth/accounts.ts";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import { verifyPassword } from "../auth/password.ts";
import { HttpProblem, unauthorized } from "./problems.ts";

declare module "fastify" {
  interface Session {
    actor?: SessionActor;
  }
}

export const sessionDurationMs = 8 * 60 * 60 * 1000;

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
  request: FastifyRequest,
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
  request: FastifyRequest,
): SessionActor | undefined {
  const actor = request.session.get("actor");
  return actor !== undefined && actor.expiresAt > Date.now()
    ? actor
    : undefined;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  persistence: Persistence,
  authenticate: LoginIdentityProvider = localPasswordProvider(persistence),
): void {
  app.post<{ Body: LoginCredentials }>(
    "/api/v1/login",
    {
      bodyLimit: 8192,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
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
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["username", "password"],
          properties: {
            username: {
              type: "string",
              minLength: 1,
              maxLength: maxUsernameLength,
            },
            password: {
              type: "string",
              minLength: 1,
              maxLength: maxPasswordLength,
            },
          },
        },
      },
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

      await request.session.regenerate();
      request.session.set("actor", actor);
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
    await request.session.destroy();
    void reply.code(204).header("Cache-Control", "no-store").send();
  });
}
