import type { JsonValue, StorageTransaction } from "@getriebe/persistence";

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

export async function getRole(
  tx: StorageTransaction,
  key: string,
): Promise<Role | undefined> {
  const record = await tx.get("roles", key);
  return record === undefined ? undefined : toRole(key, record);
}

export async function listRoles(
  tx: StorageTransaction,
): Promise<readonly Role[]> {
  return (await tx.list("roles")).map(({ id, value }) => toRole(id, value));
}

export async function saveRole(
  tx: StorageTransaction,
  role: Role,
): Promise<void> {
  await tx.put("roles", role.key, { name: role.name });
}

export async function deleteRole(
  tx: StorageTransaction,
  key: string,
): Promise<void> {
  await tx.delete("roles", key);
}
