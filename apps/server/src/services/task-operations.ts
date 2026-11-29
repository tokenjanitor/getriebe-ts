import { Data, Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import { activityData } from "../instances/data.ts";
import { loadModelExecution } from "../instances/execution.ts";
import { getProcessInstance } from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import {
  getServiceExecution,
  retryServiceTask,
  ServiceRetryRejected,
} from "./repository.ts";

export class ServiceExecutionNotFound extends Data.TaggedError(
  "ServiceExecutionNotFound",
) {}

export class ServiceRetryForbidden extends Data.TaggedError(
  "ServiceRetryForbidden",
) {}

export const readableExecution = Effect.fn("ServiceTask.readableExecution")(
  function* (tx: StorageTransaction, id: string, actor: Account) {
    const execution = yield* getServiceExecution(tx, id);
    if (execution === undefined) return yield* new ServiceExecutionNotFound();
    const instance = yield* getProcessInstance(tx, execution.instanceId);
    if (
      instance === undefined ||
      !(yield* canReadProcessInstance(tx, actor, instance))
    )
      return yield* new ServiceExecutionNotFound();
    return { execution, instance };
  },
);

export const retryServiceExecution = Effect.fn("ServiceTask.retryExecution")(
  function* (tx: StorageTransaction, id: string, actor: Account) {
    if (!actor.permissions.includes("admin"))
      return yield* new ServiceRetryForbidden();
    const { execution, instance } = yield* readableExecution(tx, id, actor);
    const version = yield* getModelVersion(tx, instance.versionId);
    const model =
      version === undefined
        ? undefined
        : yield* loadModelExecution(tx, version);
    const workflow = model?.workflow.restore(instance.workflowSnapshot);
    const active = workflow?.activities.find(
      ({ id }) => id === execution.activityId,
    );
    if (
      workflow?.status !== "running" ||
      !active ||
      model?.findElement(active.nodeId).version.id !== execution.versionId
    )
      return yield* new ServiceRetryRejected({ reason: "service-not-active" });
    return yield* retryServiceTask(
      tx,
      execution,
      actor,
      instance,
      activityData(instance, workflow, active.scopeExecutionId),
    );
  },
);
