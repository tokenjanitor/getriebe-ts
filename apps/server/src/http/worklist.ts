import {
  type Persistence,
  PersistenceError,
  type StorageTransaction,
} from "@getriebe/persistence";
import {
  AssignmentError,
  assertCanAct,
  seesWorkItem,
  type TaskAction,
} from "@getriebe/resource";
import type { FastifyInstance } from "fastify";
import type { Account } from "../auth/accounts.ts";
import {
  attemptView,
  taskDetail,
  taskSummary,
} from "../worklist/presentation.ts";
import {
  actorSnapshot,
  getTask,
  listTasks,
  recordEvent,
  type TaskAttempt,
  taskActor,
  type UserTask,
} from "../worklist/repository.ts";
import type { Completion } from "../worklist/service.ts";
import { requireActor } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, problemDetails } from "./problems.ts";

type TaskPath = { taskId: string };
type WorklistQuery = PageQuery & { roleKey?: string; instanceId?: string };
export type TaskCompletionRequest = { attemptId: string; result: unknown };

export interface WorklistServices {
  canViewInstance(
    tx: StorageTransaction,
    instanceId: string,
    actor: Account,
  ): Promise<boolean>;
  complete(
    tx: StorageTransaction,
    task: UserTask,
    actor: Account,
    request: TaskCompletionRequest,
  ): Promise<Completion>;
  startAttempt(
    tx: StorageTransaction,
    task: UserTask,
    actor: Account,
  ): Promise<TaskAttempt>;
}

function notFound(): HttpProblem {
  return new HttpProblem(404, "task-not-found", "Task not found");
}

export async function visibleTask(
  tx: StorageTransaction,
  taskId: string,
  actor: Account,
  canViewInstance: WorklistServices["canViewInstance"],
) {
  const task = await getTask(tx, taskId);
  if (
    task === undefined ||
    !(
      seesWorkItem(task, taskActor(actor)) ||
      (await canViewInstance(tx, task.instanceId, actor))
    )
  ) {
    throw notFound();
  }
  return task;
}

export function assertAssignment(
  task: UserTask,
  account: Account,
  action: TaskAction,
): void {
  try {
    assertCanAct(task, taskActor(account), action);
  } catch (error) {
    if (!(error instanceof AssignmentError)) throw error;
    throw new HttpProblem(
      error.code === "forbidden" ? 403 : 409,
      error.code,
      error.message,
    );
  }
}

export function registerWorklistRoutes(
  app: FastifyInstance,
  persistence: Persistence,
  services: WorklistServices,
): void {
  app.get<{ Querystring: WorklistQuery }>("/api/v1/worklist", async (request) =>
    persistence.transaction(async (tx) => {
      const actor = await requireActor(tx, request);
      const { roleKey, instanceId } = request.query;
      if (
        (roleKey !== undefined && typeof roleKey !== "string") ||
        (instanceId !== undefined && typeof instanceId !== "string")
      ) {
        throw new HttpProblem(400, "invalid-filter", "Invalid worklist filter");
      }
      const resourceActor = taskActor(actor);
      const tasks = (await listTasks(tx)).filter(
        (task) =>
          seesWorkItem(task, resourceActor) &&
          (roleKey === undefined || task.role?.key === roleKey) &&
          (instanceId === undefined || task.instanceId === instanceId),
      );
      return paginate(
        JSON.stringify(["worklist", roleKey, instanceId]),
        tasks.map((task) => taskSummary(task, actor)),
        ({ createdAt, id }) => `${createdAt}/${id}`,
        request.query,
      );
    }),
  );

  app.get<{ Params: TaskPath }>("/api/v1/tasks/:taskId", async (request) =>
    persistence.transaction(async (tx) => {
      const actor = await requireActor(tx, request);
      return taskDetail(
        await visibleTask(
          tx,
          request.params.taskId,
          actor,
          services.canViewInstance,
        ),
        actor,
      );
    }),
  );

  app.get<{ Params: TaskPath; Querystring: PageQuery }>(
    "/api/v1/tasks/:taskId/history",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const task = await visibleTask(
          tx,
          request.params.taskId,
          actor,
          services.canViewInstance,
        );
        return paginate(
          `task-history:${task.id}`,
          task.history,
          ({ sequence }) => String(sequence).padStart(16, "0"),
          request.query,
        );
      });
    },
  );

  app.post<{ Params: TaskPath }>(
    "/api/v1/tasks/:taskId/claim",
    async (request) =>
      persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const task = await visibleTask(
          tx,
          request.params.taskId,
          actor,
          services.canViewInstance,
        );
        assertAssignment(task, actor, "claim");
        const assignee = actorSnapshot(actor);
        return taskDetail(
          await recordEvent(
            tx,
            { ...task, assignee },
            { origin: "user", actor: assignee, event: "claimed" },
          ),
          actor,
        );
      }),
  );

  app.post<{ Params: TaskPath }>(
    "/api/v1/tasks/:taskId/release",
    async (request) =>
      persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const task = await visibleTask(
          tx,
          request.params.taskId,
          actor,
          services.canViewInstance,
        );
        assertAssignment(task, actor, "release");
        const { assignee: _old, ...released } = task;
        return taskDetail(
          await recordEvent(tx, released, {
            origin: "user",
            actor: actorSnapshot(actor),
            event: "released",
            reason: "manual",
          }),
          actor,
        );
      }),
  );

  app.post<{ Params: TaskPath; Body: TaskCompletionRequest }>(
    "/api/v1/tasks/:taskId/complete",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["attemptId", "result"],
          properties: {
            attemptId: { type: "string", minLength: 1 },
            result: { type: "object" },
          },
        },
      },
    },
    async (request, reply) => {
      const run = () =>
        persistence.transaction(async (tx) => {
          const actor = await requireActor(tx, request);
          const task = await visibleTask(
            tx,
            request.params.taskId,
            actor,
            services.canViewInstance,
          );
          assertAssignment(task, actor, "complete");
          const result = await services.complete(tx, task, actor, request.body);
          return result.status === "accepted"
            ? {
                status: "accepted" as const,
                detail: taskDetail(result.task, actor),
              }
            : result;
        });
      let detail: Awaited<ReturnType<typeof run>>;
      try {
        detail = await run();
      } catch (error) {
        if (!(error instanceof PersistenceError) || error.code !== "conflict")
          throw error;
        // A known serialization abort has no external effects and can be checked again.
        detail = await run();
      }
      if (detail.status === "invalid-task-recipient") {
        return reply
          .code(422)
          .type("application/problem+json")
          .send(
            problemDetails(
              422,
              "invalid-task-recipient",
              "A task recipient could not be resolved",
            ),
          );
      }
      if (detail.status === "data-conflict") {
        return reply
          .code(409)
          .type("application/problem+json")
          .send({
            ...problemDetails(
              409,
              "data-conflict",
              "Process data changed after this attempt started",
            ),
            taskId: request.params.taskId,
            attemptId: request.body.attemptId,
          });
      }
      return detail.detail;
    },
  );

  app.post<{ Params: TaskPath }>(
    "/api/v1/tasks/:taskId/attempts",
    async (request, reply) => {
      const { task, attempt } = await persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const task = await visibleTask(
          tx,
          request.params.taskId,
          actor,
          services.canViewInstance,
        );
        assertAssignment(task, actor, "complete");
        return { task, attempt: await services.startAttempt(tx, task, actor) };
      });
      return reply
        .code(201)
        .header("Location", `/api/v1/tasks/${task.id}/attempts/${attempt.id}`)
        .send(attemptView(task, attempt));
    },
  );
  app.get<{ Params: TaskPath & { attemptId: string } }>(
    "/api/v1/tasks/:taskId/attempts/:attemptId",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        const task = await visibleTask(
          tx,
          request.params.taskId,
          actor,
          services.canViewInstance,
        );
        const attempt = task.attempts.find(
          ({ id }) => id === request.params.attemptId,
        );
        if (attempt === undefined)
          throw new HttpProblem(
            404,
            "attempt-not-found",
            "Task attempt not found",
          );
        return attemptView(task, attempt);
      });
    },
  );
}
