import type { StorageTransaction } from "@getriebe/persistence";
import { Clock, Data, Effect } from "effect";
import {
  storageOperation,
  type TransactionService,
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

type LoginIdentity = Omit<SessionActor, "expiresAt">;

/** Resolve credentials to an existing account and its session version. */
export type LoginIdentityProvider = (
  credentials: LoginCredentials,
) => Promise<LoginIdentity | undefined>;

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

  const account = yield* storageOperation(() => getActiveAccount(tx, actor));
  if (account === undefined) return yield* new SessionNotAuthenticated();
  return account;
});

export function makeLogin(
  transactions: TransactionService,
  sessionDurationMs: number,
  authenticate?: LoginIdentityProvider,
) {
  const identify = authenticate
    ? (credentials: LoginCredentials) =>
        Effect.tryPromise({
          try: () => authenticate(credentials),
          catch: (cause) => new IdentityProviderFailure({ cause }),
        })
    : Effect.fn("Auth.identifyLocal")(function* ({
        username,
        password,
      }: LoginCredentials) {
        const account = yield* transactions.run((tx) =>
          storageOperation(() => findAccountByUsername(tx, username)),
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
      ...identity,
      expiresAt: (yield* Clock.currentTimeMillis) + sessionDurationMs,
    };
    const active = yield* transactions.run((tx) =>
      storageOperation(() => getActiveAccount(tx, actor)),
    );
    if (active === undefined) return yield* new InvalidLogin();
    return { actor, active };
  });
}
