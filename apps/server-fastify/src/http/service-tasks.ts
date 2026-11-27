import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import type { FastifyInstance } from "fastify";
import type { Account } from "../auth/accounts.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import { compileVersion } from "../instances/execution.ts";
import { getProcessInstance } from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import {
  serviceAttemptView,
  serviceExecutionView,
} from "../services/presentation.ts";
import {
  getServiceExecution,
  retryServiceTask,
} from "../services/repository.ts";
import { requireActor } from "./auth.ts";
import { HttpProblem } from "./problems.ts";

interface ExecutionParams {
  readonly executionId: string;
}

async function readableExecution(
  tx: StorageTransaction,
  id: string,
  actor: Account,
) {
  const execution = await getServiceExecution(tx, id);
  const instance =
    execution === undefined
      ? undefined
      : await getProcessInstance(tx, execution.instanceId);
  if (
    !execution ||
    !instance ||
    !(await canReadProcessInstance(tx, actor, instance))
  )
    throw new HttpProblem(
      404,
      "service-execution-not-found",
      "Service execution not found",
    );
  return { execution, instance };
}

export function registerServiceTaskRoutes(
  app: FastifyInstance,
  persistence: Persistence,
): void {
  const path = "/api/v1/service-tasks/:executionId";
  app.get<{ Params: ExecutionParams }>(path, (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return persistence.transaction(async (tx) => {
      const { execution } = await readableExecution(
        tx,
        request.params.executionId,
        await requireActor(tx, request),
      );
      return serviceExecutionView(execution);
    });
  });

  app.get<{ Params: ExecutionParams & { readonly attemptId: string } }>(
    `${path}/attempts/:attemptId`,
    (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const { execution } = await readableExecution(
          tx,
          request.params.executionId,
          actor,
        );
        const attempt = execution.attempts.find(
          ({ id }) => id === request.params.attemptId,
        );
        if (!attempt)
          throw new HttpProblem(
            404,
            "service-attempt-not-found",
            "Service attempt not found",
          );
        return serviceAttemptView(attempt, actor.permissions.includes("admin"));
      });
    },
  );

  app.post<{ Params: ExecutionParams }>(
    `${path}/attempts`,
    async (request, reply) => {
      if (request.body !== undefined)
        throw new HttpProblem(
          400,
          "unexpected-body",
          "This operation takes no request body",
        );
      const attempt = await persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        if (!actor.permissions.includes("admin"))
          throw new HttpProblem(
            403,
            "forbidden",
            "Administrator permission required",
          );
        const { execution, instance } = await readableExecution(
          tx,
          request.params.executionId,
          actor,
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
        return retryServiceTask(tx, execution, actor, instance);
      });
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .header(
          "Location",
          [
            "/api/v1/service-tasks",
            attempt.executionId,
            "attempts",
            attempt.id,
          ].join("/"),
        )
        .send(serviceAttemptView(attempt));
    },
  );
}
