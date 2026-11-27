import type { StorageTransaction } from "@getriebe/persistence";

export async function retainUserReference(
  tx: StorageTransaction,
  userId: string,
): Promise<void> {
  await tx.put("history-user-refs", userId, true);
}

export async function retainRoleReference(
  tx: StorageTransaction,
  roleKey: string,
): Promise<void> {
  await tx.put("history-role-refs", roleKey, true);
}

export async function userReferenced(
  tx: StorageTransaction,
  id: string,
): Promise<boolean> {
  return (await tx.get("history-user-refs", id)) === true;
}

export async function roleReferenced(
  tx: StorageTransaction,
  key: string,
): Promise<boolean> {
  return (await tx.get("history-role-refs", key)) === true;
}
