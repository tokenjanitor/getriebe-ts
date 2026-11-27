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
import { Inject, Injectable } from "@nestjs/common";
import type { Account, SessionActor } from "../auth/accounts.ts";
import { requireActor } from "../auth/identity.ts";
import { type PageQuery, paginate } from "../http/pagination.ts";
import { HttpProblem } from "../http/problems.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import { attemptView, taskDetail, taskSummary } from "./presentation.ts";
import {
  actorSnapshot,
  getTask,
  listTasks,
  recordEvent,
  taskActor,
  type UserTask,
} from "./repository.ts";
import {
  canViewInstance,
  completeUserTask,
  startTaskAttempt,
  type TaskCompletionRequest,
} from "./service.ts";

export type WorklistQuery = PageQuery & {
  roleKey?: string;
  instanceId?: string;
};

async function visibleTask(
  tx: StorageTransaction,
  taskId: string,
  actor: Account,
) {
  const item = await getTask(tx, taskId);
  if (
    !item ||
    !(
      seesWorkItem(item, taskActor(actor)) ||
      (await canViewInstance(tx, item.instanceId, actor))
    )
  ) {
    throw new HttpProblem(404, "task-not-found", "Task not found");
  }
  return item;
}

function assertAssignment(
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

@Injectable()
export class WorklistService {
  private readonly persistence: Persistence;

  constructor(@Inject(serverRuntime) runtime: ServerRuntime) {
    this.persistence = runtime.persistence;
  }

  private withTask<T>(
    actor: SessionActor | undefined,
    taskId: string,
    perform: (
      tx: StorageTransaction,
      task: UserTask,
      account: Account,
    ) => Promise<T> | T,
  ): Promise<T> {
    return this.persistence.transaction(async (tx) => {
      const account = await requireActor(tx, actor);
      const task = await visibleTask(tx, taskId, account);
      return perform(tx, task, account);
    });
  }

  list(actor: SessionActor | undefined, query: WorklistQuery) {
    return this.persistence.transaction(async (tx) => {
      const account = await requireActor(tx, actor);
      const { roleKey, instanceId } = query;
      if (
        (roleKey !== undefined && typeof roleKey !== "string") ||
        (instanceId !== undefined && typeof instanceId !== "string")
      ) {
        throw new HttpProblem(400, "invalid-filter", "Invalid worklist filter");
      }
      const resourceActor = taskActor(account);
      const tasks = (await listTasks(tx)).filter(
        (task) =>
          seesWorkItem(task, resourceActor) &&
          (roleKey === undefined || task.role?.key === roleKey) &&
          (instanceId === undefined || task.instanceId === instanceId),
      );
      return paginate(
        JSON.stringify(["worklist", roleKey, instanceId]),
        tasks.map((task) => taskSummary(task, account)),
        ({ createdAt, id }) => `${createdAt}/${id}`,
        query,
      );
    });
  }

  detail(actor: SessionActor | undefined, taskId: string) {
    return this.withTask(actor, taskId, (_tx, task, account) =>
      taskDetail(task, account),
    );
  }

  history(actor: SessionActor | undefined, taskId: string, query: PageQuery) {
    return this.withTask(actor, taskId, (_tx, task) =>
      paginate(
        `task-history:${task.id}`,
        task.history,
        ({ sequence }) => String(sequence).padStart(16, "0"),
        query,
      ),
    );
  }

  claim(actor: SessionActor | undefined, taskId: string) {
    return this.withTask(actor, taskId, async (tx, task, account) => {
      assertAssignment(task, account, "claim");
      const assignee = actorSnapshot(account);
      return taskDetail(
        await recordEvent(
          tx,
          { ...task, assignee },
          { origin: "user", actor: assignee, event: "claimed" },
        ),
        account,
      );
    });
  }

  release(actor: SessionActor | undefined, taskId: string) {
    return this.withTask(actor, taskId, async (tx, task, account) => {
      assertAssignment(task, account, "release");
      const { assignee: _old, ...released } = task;
      return taskDetail(
        await recordEvent(tx, released, {
          origin: "user",
          actor: actorSnapshot(account),
          event: "released",
          reason: "manual",
        }),
        account,
      );
    });
  }

  async complete(
    actor: SessionActor | undefined,
    taskId: string,
    request: TaskCompletionRequest,
  ) {
    const run = () =>
      this.withTask(actor, taskId, async (tx, task, account) => {
        assertAssignment(task, account, "complete");
        const result = await completeUserTask(tx, task, account, request);
        return result.status === "accepted"
          ? {
              status: "accepted" as const,
              detail: taskDetail(result.task, account),
            }
          : result;
      });
    try {
      return await run();
    } catch (error) {
      // Only a confirmed serialization abort can be tried again.
      if (error instanceof PersistenceError && error.code === "conflict")
        return await run();
      throw error;
    }
  }

  startAttempt(actor: SessionActor | undefined, taskId: string) {
    return this.withTask(actor, taskId, async (tx, task, account) => {
      assertAssignment(task, account, "complete");
      return attemptView(task, await startTaskAttempt(tx, task, account));
    });
  }

  attempt(actor: SessionActor | undefined, taskId: string, attemptId: string) {
    return this.withTask(actor, taskId, (_tx, task) => {
      const attempt = task.attempts.find(({ id }) => id === attemptId);
      if (attempt === undefined)
        throw new HttpProblem(
          404,
          "attempt-not-found",
          "Task attempt not found",
        );
      return attemptView(task, attempt);
    });
  }
}
