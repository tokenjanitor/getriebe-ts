import type { JsonValue } from "@getriebe/persistence";
import { Effect } from "effect";
import type { StorageTransaction } from "../persistence/transactions.ts";

export type Permission = "admin" | "model_manage" | "process_start";

export interface Account {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly active: boolean;
  readonly roles: readonly string[];
  readonly permissions: readonly Permission[];
  readonly passwordHash: string;
  readonly sessionVersion: string;
}

export interface SessionActor {
  readonly userId: string;
  readonly sessionVersion: string;
  readonly expiresAt: number;
}

export interface Profile {
  readonly user: {
    readonly id: string;
    readonly username: string;
    readonly displayName: string;
  };
  readonly roles: readonly string[];
  readonly permissions: readonly Permission[];
}

function isObject(
  value: JsonValue | undefined,
): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: JsonValue): value is string {
  return typeof value === "string";
}

function isPermission(value: JsonValue): value is Permission {
  return (
    value === "admin" || value === "model_manage" || value === "process_start"
  );
}

function readAccount(
  value: JsonValue | undefined,
  id: string,
): Account | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (
    !isObject(value) ||
    typeof value.username !== "string" ||
    typeof value.displayName !== "string" ||
    typeof value.active !== "boolean" ||
    !Array.isArray(value.roles) ||
    !value.roles.every(isString) ||
    !Array.isArray(value.permissions) ||
    !value.permissions.every(isPermission) ||
    typeof value.passwordHash !== "string" ||
    typeof value.sessionVersion !== "string"
  ) {
    throw new Error("Invalid stored account");
  }

  return {
    id,
    username: value.username,
    displayName: value.displayName,
    active: value.active,
    roles: value.roles,
    permissions: value.permissions,
    passwordHash: value.passwordHash,
    sessionVersion: value.sessionVersion,
  };
}

export const getAccount = Effect.fn("Accounts.getAccount")(function* (
  tx: StorageTransaction,
  id: string,
) {
  return readAccount(yield* tx.get("accounts", id), id);
});

export const listAccounts = Effect.fn("Accounts.listAccounts")(function* (
  tx: StorageTransaction,
) {
  const accounts: Account[] = [];
  for (const { id, value } of yield* tx.list("accounts")) {
    const account = readAccount(value, id);
    if (account !== undefined) accounts.push(account);
  }
  return accounts;
});

export const deleteAccount = Effect.fn("Accounts.deleteAccount")(function* (
  tx: StorageTransaction,
  id: string,
) {
  yield* tx.delete("accounts", id);
});

export const findAccountByUsername = Effect.fn(
  "Accounts.findAccountByUsername",
)(function* (tx: StorageTransaction, username: string) {
  for (const entry of yield* tx.list("accounts")) {
    const account = readAccount(entry.value, entry.id);
    if (account?.username === username) {
      return account;
    }
  }
  return undefined;
});

export const saveAccount = Effect.fn("Accounts.saveAccount")(function* (
  tx: StorageTransaction,
  account: Account,
) {
  const { id, ...record } = account;
  yield* tx.put("accounts", id, record);
});

export const getActiveAccount = Effect.fn("Accounts.getActiveAccount")(
  function* (tx: StorageTransaction, actor: SessionActor) {
    const account = yield* getAccount(tx, actor.userId);
    return account?.active && account.sessionVersion === actor.sessionVersion
      ? account
      : undefined;
  },
);

export function profileOf(account: Account): Profile {
  return {
    user: {
      id: account.id,
      username: account.username,
      displayName: account.displayName,
    },
    roles: account.roles,
    permissions: account.permissions,
  };
}
