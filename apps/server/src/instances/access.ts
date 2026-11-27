import type { StorageTransaction } from "@getriebe/persistence";
import type { Account } from "../auth/accounts.ts";
import { listProcessInstances, type ProcessInstance } from "./repository.ts";

export async function canReadProcessInstance(
  _tx: StorageTransaction,
  actor: Account,
  instance: ProcessInstance,
): Promise<boolean> {
  return actor.permissions.includes("admin") || instance.startedBy === actor.id;
}

export async function authorizedProcessVersionIds(
  tx: StorageTransaction,
  actor: Account,
): Promise<ReadonlySet<string>> {
  const versions = new Set<string>();
  for (const instance of await listProcessInstances(tx)) {
    if (await canReadProcessInstance(tx, actor, instance))
      versions.add(instance.versionId);
  }
  return versions;
}
