import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import { Inject, Injectable } from "@nestjs/common";
import type { Account, SessionActor } from "../auth/accounts.ts";
import { requireActor } from "../auth/identity.ts";
import { HttpProblem } from "../http/problems.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import { compileVersion } from "../instances/execution.ts";
import { getProcessInstance } from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import { serviceAttemptView, serviceExecutionView } from "./presentation.ts";
import { getServiceExecution, retryServiceTask } from "./repository.ts";

async function readableExecution(
  tx: StorageTransaction,
  id: string,
  actor: Account,
) {
  const execution = await getServiceExecution(tx, id);
  const instance =
    execution && (await getProcessInstance(tx, execution.instanceId));
  if (
    !execution ||
    !instance ||
    !(await canReadProcessInstance(tx, actor, instance))
  ) {
    throw new HttpProblem(
      404,
      "service-execution-not-found",
      "Service execution not found",
    );
  }
  return { execution, instance };
}

@Injectable()
export class ServiceTasksService {
  private readonly persistence: Persistence;

  constructor(@Inject(serverRuntime) runtime: ServerRuntime) {
    this.persistence = runtime.persistence;
  }

  execution(actor: SessionActor | undefined, executionId: string) {
    return this.persistence.transaction(async (tx) => {
      const account = await requireActor(tx, actor);
      const { execution } = await readableExecution(tx, executionId, account);
      return serviceExecutionView(execution);
    });
  }

  attempt(
    actor: SessionActor | undefined,
    executionId: string,
    attemptId: string,
  ) {
    return this.persistence.transaction(async (tx) => {
      const account = await requireActor(tx, actor);
      const { execution } = await readableExecution(tx, executionId, account);
      const attempt = execution.attempts.find(({ id }) => id === attemptId);
      if (!attempt)
        throw new HttpProblem(
          404,
          "service-attempt-not-found",
          "Service attempt not found",
        );
      return serviceAttemptView(attempt, account.permissions.includes("admin"));
    });
  }

  retry(actor: SessionActor | undefined, executionId: string) {
    return this.persistence.transaction(async (tx) => {
      const account = await requireActor(tx, actor);
      if (!account.permissions.includes("admin"))
        throw new HttpProblem(
          403,
          "forbidden",
          "Administrator permission required",
        );
      const { execution, instance } = await readableExecution(
        tx,
        executionId,
        account,
      );
      const version = await getModelVersion(tx, execution.versionId);
      const workflow =
        version && compileVersion(version).restore(instance.workflowSnapshot);
      if (
        workflow?.status !== "running" ||
        !workflow.activities.some(({ id }) => id === execution.activityId)
      )
        throw new HttpProblem(
          409,
          "service-not-active",
          "Service task is no longer active",
        );
      return serviceAttemptView(
        await retryServiceTask(tx, execution, account, instance),
      );
    });
  }
}
