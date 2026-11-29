import { seesWorkItem } from "@getriebe/resource";
import { Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { listTasks, taskActor } from "../worklist/repository.ts";
import { listProcessInstances, type ProcessInstance } from "./repository.ts";

export const canReadProcessInstance = Effect.fn("Instances.canRead")(function* (
  tx: StorageTransaction,
  actor: Account,
  instance: ProcessInstance,
) {
  if (actor.permissions.includes("admin") || instance.startedBy === actor.id)
    return true;
  const participated = yield* tx.get(
    `instance-participants:${instance.id}`,
    actor.id,
  );
  if (participated === true) return true;
  const actorForTask = taskActor(actor);
  return (yield* listTasks(tx)).some(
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
  for (const instance of yield* listProcessInstances(tx)) {
    if (yield* canReadProcessInstance(tx, actor, instance)) {
      versions.add(instance.versionId);
      for (const call of instance.callHistory ?? [])
        versions.add(call.targetVersionId);
    }
  }
  return versions;
});
