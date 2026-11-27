import { Clock, Data, Effect } from "effect";
import type {
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import {
  findAccountByUsername,
  getActiveAccount,
  type SessionActor,
} from "./accounts.ts";
import { verifyPassword } from "./password.ts";

export interface LoginCredentials {
  username: string;
  password: string;
}

export type LoginIdentity = Omit<SessionActor, "expiresAt">;

/** Resolve credentials to an existing account and its session version. */
export type LoginIdentityProvider = (
  credentials: LoginCredentials,
) => Effect.Effect<LoginIdentity | undefined, IdentityProviderFailure>;

export class InvalidLogin extends Data.TaggedError("InvalidLogin") {}
export class SessionNotAuthenticated extends Data.TaggedError(
  "SessionNotAuthenticated",
) {}
export class IdentityProviderFailure extends Data.TaggedError(
  "IdentityProviderFailure",
)<{ readonly cause: unknown }> {}

export const resolveActor = Effect.fn("Auth.resolveActor")(function* (
  tx: StorageTransaction,
  actor: SessionActor | undefined,
) {
  if (
    actor === undefined ||
    actor.expiresAt <= (yield* Clock.currentTimeMillis)
  )
    return yield* new SessionNotAuthenticated();

  const account = yield* getActiveAccount(tx, actor);
  if (account === undefined) return yield* new SessionNotAuthenticated();
  return account;
});

export function makeLogin(
  transactions: TransactionService,
  sessionDurationMs: number,
  authenticate?: LoginIdentityProvider,
) {
  const identify =
    authenticate ??
    Effect.fn("Auth.identifyLocal")(function* ({
      username,
      password,
    }: LoginCredentials) {
      const account = yield* transactions.run((tx) =>
        findAccountByUsername(tx, username),
      );
      const valid = yield* verifyPassword(password, account?.passwordHash);
      return valid && account?.active
        ? { userId: account.id, sessionVersion: account.sessionVersion }
        : undefined;
    });

  return Effect.fn("Auth.login")(function* (credentials: LoginCredentials) {
    const identity = yield* identify(credentials);
    if (identity === undefined) return yield* new InvalidLogin();
    const actor: SessionActor = {
      userId: identity.userId,
      sessionVersion: identity.sessionVersion,
      expiresAt: (yield* Clock.currentTimeMillis) + sessionDurationMs,
    };
    const active = yield* transactions.run((tx) => getActiveAccount(tx, actor));
    if (active === undefined) return yield* new InvalidLogin();
    return { actor, active };
  });
}
