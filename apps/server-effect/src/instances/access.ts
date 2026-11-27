import type { StorageTransaction } from "@getriebe/persistence";
import { seesWorkItem } from "@getriebe/resource";
import { Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import { storageOperation } from "../persistence/transactions.ts";
import { listTasks, taskActor } from "../worklist/repository.ts";
import { listProcessInstances, type ProcessInstance } from "./repository.ts";

export const canReadProcessInstance = Effect.fn("Instances.canRead")(function* (
  tx: StorageTransaction,
  actor: Account,
  instance: ProcessInstance,
) {
  if (actor.permissions.includes("admin") || instance.startedBy === actor.id)
    return true;
  const participated = yield* storageOperation(() =>
    tx.get(`instance-participants:${instance.id}`, actor.id),
  );
  if (participated === true) return true;
  const actorForTask = taskActor(actor);
  return (yield* storageOperation(() => listTasks(tx))).some(
    (task) =>
      task.instanceId === instance.id &&
      task.state === "open" &&
      seesWorkItem(task, actorForTask),
  );
});

export const authorizedProcessVersionIds = Effect.fn(
  "Instances.visibleVersionIds",
)(function* (tx: StorageTransaction, actor: Account) {
  const versions = new Set<string>();
  for (const instance of yield* storageOperation(() =>
    listProcessInstances(tx),
  )) {
    if (yield* canReadProcessInstance(tx, actor, instance))
      versions.add(instance.versionId);
  }
  return versions;
});
