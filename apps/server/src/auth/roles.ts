import type { JsonValue } from "@getriebe/persistence";
import { Effect } from "effect";
import type { StorageTransaction } from "../persistence/transactions.ts";

export interface Role {
  readonly key: string;
  readonly name: string;
}

function toRole(key: string, record: JsonValue): Role {
  if (
    record === null ||
    typeof record !== "object" ||
    !("name" in record) ||
    typeof record.name !== "string"
  ) {
    throw new Error("Invalid stored role");
  }
  return { key, name: record.name };
}

export const getRole = Effect.fn("Roles.getRole")(function* (
  tx: StorageTransaction,
  key: string,
) {
  const record = yield* tx.get("roles", key);
  return record === undefined ? undefined : toRole(key, record);
});

export const listRoles = Effect.fn("Roles.listRoles")(function* (
  tx: StorageTransaction,
) {
  return (yield* tx.list("roles")).map(({ id, value }) => toRole(id, value));
});

export const saveRole = Effect.fn("Roles.saveRole")(function* (
  tx: StorageTransaction,
  role: Role,
) {
  yield* tx.put("roles", role.key, { name: role.name });
});

export const deleteRole = Effect.fn("Roles.deleteRole")(function* (
  tx: StorageTransaction,
  key: string,
) {
  yield* tx.delete("roles", key);
});
