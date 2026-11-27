import type { JsonValue, StorageTransaction } from "@getriebe/persistence";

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

export async function getAccount(
  tx: StorageTransaction,
  id: string,
): Promise<Account | undefined> {
  return readAccount(await tx.get("accounts", id), id);
}

export async function listAccounts(
  tx: StorageTransaction,
): Promise<readonly Account[]> {
  const accounts: Account[] = [];
  for (const { id, value } of await tx.list("accounts")) {
    const account = readAccount(value, id);
    if (account !== undefined) accounts.push(account);
  }
  return accounts;
}

export async function deleteAccount(
  tx: StorageTransaction,
  id: string,
): Promise<void> {
  await tx.delete("accounts", id);
}

export async function findAccountByUsername(
  tx: StorageTransaction,
  username: string,
): Promise<Account | undefined> {
  for (const entry of await tx.list("accounts")) {
    const account = readAccount(entry.value, entry.id);
    if (account?.username === username) {
      return account;
    }
  }
  return undefined;
}

export async function saveAccount(
  tx: StorageTransaction,
  account: Account,
): Promise<void> {
  const { id, ...record } = account;
  await tx.put("accounts", id, record);
}

export async function getActiveAccount(
  tx: StorageTransaction,
  actor: SessionActor,
): Promise<Account | undefined> {
  const account = await getAccount(tx, actor.userId);
  return account?.active && account.sessionVersion === actor.sessionVersion
    ? account
    : undefined;
}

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
