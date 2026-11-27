import type { Persistence } from "@getriebe/persistence";
import type { FastifyInstance } from "fastify";
import { retainUserReference } from "../auth/references.ts";
import { canReadProcessInstance } from "../instances/access.ts";
import { assignmentIssues } from "../instances/assignment-issues.ts";
import { driveInstance, initializeInstance } from "../instances/execution.ts";
import { publicIssue } from "../instances/issue-view.ts";
import {
  getProcessInstance,
  listProcessInstances,
  type ProcessInstance,
  saveProcessInstance,
} from "../instances/repository.ts";
import { selectStartableVersion } from "../models/versions.ts";
import {
  serviceExecutionView,
  serviceIssue,
} from "../services/presentation.ts";
import { listServiceExecutions } from "../services/repository.ts";
import { taskSummary } from "../worklist/presentation.ts";
import { listTasks } from "../worklist/repository.ts";
import { requireActor } from "./auth.ts";
import type { ModelRegistryConfiguration } from "./models.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem } from "./problems.ts";

interface StartRequest {
  readonly versionId?: string;
  readonly data?: unknown;
}

interface InstanceQuery extends PageQuery {
  readonly modelId?: string;
  readonly status?: string;
}

function viewOf(instance: ProcessInstance) {
  const { id, modelId, versionId, status, createdAt } = instance;
  return { id, modelId, versionId, status, createdAt };
}

function instanceNotFound(): HttpProblem {
  return new HttpProblem(
    404,
    "instance-not-found",
    "Process instance not found",
  );
}

export function registerInstanceRoutes(
  app: FastifyInstance,
  persistence: Persistence,
  modelRegistry: ModelRegistryConfiguration,
): void {
  app.post<{ Params: { modelId: string }; Body: StartRequest }>(
    "/api/v1/models/:modelId/instances",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            versionId: { type: "string", minLength: 1, maxLength: 128 },
            data: {},
          },
        },
      },
    },
    async (request, reply) => {
      const { modelId } = request.params;
      const { versionId, data = {} } = request.body ?? {};
      const instance = await persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        if (!actor.permissions.includes("process_start")) {
          throw new HttpProblem(
            403,
            "forbidden",
            "Process start permission required",
          );
        }
        const version = await selectStartableVersion(
          tx,
          modelId,
          versionId,
          modelRegistry.availableCapabilities,
        );
        const started = initializeInstance(version, actor.id, data);
        const progressed = await driveInstance(tx, started, version);
        await saveProcessInstance(tx, progressed);
        await retainUserReference(tx, actor.id);
        return progressed;
      });

      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .header("Location", `/api/v1/instances/${instance.id}`)
        .send(viewOf(instance));
    },
  );

  app.get<{ Querystring: InstanceQuery }>(
    "/api/v1/instances",
    async (request, reply) => {
      const { modelId, status } = request.query;
      if (
        modelId !== undefined &&
        (typeof modelId !== "string" ||
          modelId.length === 0 ||
          modelId.length > 128)
      ) {
        throw new HttpProblem(
          400,
          "invalid-model-filter",
          "Model ID filter must be a nonempty identifier",
        );
      }
      if (
        status !== undefined &&
        status !== "active" &&
        status !== "completed"
      ) {
        throw new HttpProblem(
          400,
          "invalid-status-filter",
          "Instance status must be active or completed",
        );
      }
      reply.header("Cache-Control", "no-store");

      return persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const visible: ProcessInstance[] = [];
        for (const instance of await listProcessInstances(tx)) {
          if (
            (modelId === undefined || instance.modelId === modelId) &&
            (status === undefined || instance.status === status) &&
            (await canReadProcessInstance(tx, actor, instance))
          ) {
            visible.push(instance);
          }
        }
        const page = paginate(
          JSON.stringify(["instances", modelId ?? null, status ?? null]),
          visible,
          (instance) => `${instance.createdAt}/${instance.id}`,
          request.query,
          "descending",
        );
        return { ...page, items: page.items.map(viewOf) };
      });
    },
  );

  app.get<{ Params: { instanceId: string } }>(
    "/api/v1/instances/:instanceId",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const record = await getProcessInstance(tx, request.params.instanceId);
        if (
          record === undefined ||
          !(await canReadProcessInstance(tx, actor, record))
        ) {
          throw instanceNotFound();
        }
        const services = (await listServiceExecutions(tx)).filter(
          ({ instanceId }) => instanceId === record.id,
        );
        const assignmentProblems = await assignmentIssues(tx, record.id);
        const serviceIssues = services.flatMap((execution) => {
          const issue = serviceIssue(execution);
          const currentAttemptId = execution.attempts.at(-1)?.id;
          const represented = assignmentProblems.some(
            (problem) =>
              problem.serviceExecutionId === execution.id &&
              problem.attemptId === currentAttemptId,
          );
          return issue === undefined || represented ? [] : [issue];
        });
        return {
          ...viewOf(record),
          data: record.data,
          issues: [
            ...record.issues,
            ...serviceIssues,
            ...assignmentProblems,
          ].map((issue) =>
            actor.permissions.includes("admin") ? issue : publicIssue(issue),
          ),
          userTasks: (await listTasks(tx))
            .filter(
              (task) => task.instanceId === record.id && task.state === "open",
            )
            .map((task) => taskSummary(task, actor)),
          serviceTasks: services.map(serviceExecutionView),
        };
      });
    },
  );
}
