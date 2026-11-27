import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import { Inject, Injectable } from "@nestjs/common";
import { HttpProblem, unauthorized } from "../http/problems.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import {
  type Account,
  findAccountByUsername,
  getActiveAccount,
  profileOf,
  type SessionActor,
} from "./accounts.ts";
import { verifyPassword } from "./password.ts";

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
  actor: SessionActor | undefined,
): Promise<Account> {
  if (actor === undefined || actor.expiresAt <= Date.now())
    throw unauthorized();
  const account = await getActiveAccount(tx, actor);
  if (account === undefined) throw unauthorized();
  return account;
}

function invalidCredentials(): HttpProblem {
  return new HttpProblem(
    401,
    "invalid-credentials",
    "Invalid username or password",
  );
}

@Injectable()
export class SessionAuthentication {
  readonly #authenticate: LoginIdentityProvider;

  constructor(@Inject(serverRuntime) private readonly runtime: ServerRuntime) {
    this.#authenticate =
      runtime.loginIdentityProvider ??
      localPasswordProvider(runtime.persistence);
  }

  async signIn(credentials: LoginCredentials, lifetimeMs: number) {
    const identity = await this.#authenticate(credentials);
    if (identity === undefined) throw invalidCredentials();

    const actor: SessionActor = {
      userId: identity.userId,
      sessionVersion: identity.sessionVersion,
      expiresAt: Date.now() + lifetimeMs,
    };
    const account = await this.runtime.persistence.transaction((tx) =>
      getActiveAccount(tx, actor),
    );
    if (account === undefined) throw invalidCredentials();
    return { actor, profile: profileOf(account) };
  }

  profile(actor: SessionActor | undefined) {
    return this.runtime.persistence.transaction(async (tx) =>
      profileOf(await requireActor(tx, actor)),
    );
  }

  async confirmSession(actor: SessionActor | undefined): Promise<void> {
    await this.runtime.persistence.transaction((tx) => requireActor(tx, actor));
  }
}
