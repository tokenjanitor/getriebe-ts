import type { StorageTransaction } from "@getriebe/persistence";
import { seesWorkItem } from "@getriebe/resource";
import type { Account } from "../auth/accounts.ts";
import { listTasks, taskActor } from "../worklist/repository.ts";
import { listProcessInstances, type ProcessInstance } from "./repository.ts";

export async function canReadProcessInstance(
  tx: StorageTransaction,
  actor: Account,
  instance: ProcessInstance,
): Promise<boolean> {
  return (
    actor.permissions.includes("admin") ||
    instance.startedBy === actor.id ||
    (await tx.get(`instance-participants:${instance.id}`, actor.id)) === true ||
    (await listTasks(tx)).some(
      (task) =>
        task.instanceId === instance.id &&
        task.state === "open" &&
        seesWorkItem(task, taskActor(actor)),
    )
  );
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
