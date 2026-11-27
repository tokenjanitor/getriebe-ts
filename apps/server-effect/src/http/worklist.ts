import type { StorageTransaction } from "@getriebe/persistence";
import { AssignmentError, seesWorkItem } from "@getriebe/resource";
import { Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import {
  type StorageFailure,
  storageOperation,
  type TransactionService,
  Transactions,
} from "../persistence/transactions.ts";
import { completeTask, TaskCompletionBody } from "../worklist/complete-task.ts";
import {
  attemptView,
  taskDetail,
  taskSummary,
} from "../worklist/presentation.ts";
import { listTasks, taskActor, type UserTask } from "../worklist/repository.ts";
import {
  AttemptNotCurrent,
  changeTaskAssignment,
  startTaskAttempt,
  TaskAttemptUnneeded,
  TaskInputsMissing,
  TaskNotFound,
  visibleTask,
} from "../worklist/service.ts";
import { requireActorEffect } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import {
  HttpProblem,
  httpEffect,
  httpFailure,
  problemDetails,
  unauthorized,
} from "./problems.ts";
import type { RequestContext, Routes } from "./transport.ts";

type TaskPath = { taskId: string };
type WorklistQuery = PageQuery & { roleKey?: string; instanceId?: string };

type WorklistFailure =
  | HttpProblem
  | StorageFailure
  | TaskNotFound
  | AssignmentError
  | AttemptNotCurrent
  | TaskAttemptUnneeded
  | TaskInputsMissing;

function worklistProblem(error: WorklistFailure): HttpProblem {
  if (error instanceof TaskNotFound)
    return new HttpProblem(404, "task-not-found", "Task not found");
  if (error instanceof AssignmentError)
    return new HttpProblem(
      error.code === "forbidden" ? 403 : 409,
      error.code,
      error.message,
    );
  if (error instanceof AttemptNotCurrent)
    return new HttpProblem(
      409,
      "task-attempt-not-current",
      error.reason === "missing"
        ? "No current attempt"
        : "Attempt is no longer current",
    );
  if (error instanceof TaskAttemptUnneeded)
    return new HttpProblem(
      409,
      "task-attempt-unneeded",
      "The current attempt has no data conflict",
    );
  if (error instanceof TaskInputsMissing)
    return new HttpProblem(
      409,
      "task-inputs-missing",
      "Current task inputs cannot be read",
    );
  return httpFailure(error);
}

function completionProblem(
  error: Effect.Error<ReturnType<typeof completeTask>>,
): HttpProblem {
  switch (error._tag) {
    case "SessionNotAuthenticated":
      return unauthorized();
    case "CompletionNotAllowed":
      return worklistProblem(error.reason);
    case "InvalidTaskResult":
      return new HttpProblem(
        422,
        "invalid-data",
        "Task result does not match its schema",
      );
    case "CompletionRejected":
      return new HttpProblem(
        409,
        "task-completion-rejected",
        "Workflow did not accept the activity result",
      );
    default:
      return worklistProblem(error);
  }
}

export function registerWorklistRoutes(
  app: Routes,
  transactions: TransactionService,
): void {
  const withActor = <A, E extends WorklistFailure>(
    request: RequestContext,
    run: (tx: StorageTransaction, actor: Account) => Effect.Effect<A, E>,
  ) =>
    transactions
      .run((tx) =>
        requireActorEffect(tx, request).pipe(
          Effect.flatMap((actor) => run(tx, actor)),
        ),
      )
      .pipe(Effect.mapError(worklistProblem));

  const withTask = <P extends TaskPath, A, E extends WorklistFailure>(
    request: RequestContext<{ Params: P }>,
    run: (
      tx: StorageTransaction,
      task: UserTask,
      actor: Account,
    ) => Effect.Effect<A, E>,
  ) =>
    withActor(request, (tx, actor) =>
      visibleTask(tx, request.params.taskId, actor).pipe(
        Effect.flatMap((task) => run(tx, task, actor)),
      ),
    );

  app.get<{ Querystring: WorklistQuery }>("/api/v1/worklist", (request) =>
    withActor(request, (tx, actor) =>
      Effect.gen(function* () {
        const { roleKey, instanceId } = request.query;
        if (
          (roleKey !== undefined && typeof roleKey !== "string") ||
          (instanceId !== undefined && typeof instanceId !== "string")
        ) {
          return yield* Effect.fail(
            new HttpProblem(400, "invalid-filter", "Invalid worklist filter"),
          );
        }
        const resourceActor = taskActor(actor);
        const tasks = (yield* storageOperation(() => listTasks(tx))).filter(
          (task) =>
            seesWorkItem(task, resourceActor) &&
            (roleKey === undefined || task.role?.key === roleKey) &&
            (instanceId === undefined || task.instanceId === instanceId),
        );
        return yield* httpEffect(() =>
          paginate(
            JSON.stringify(["worklist", roleKey, instanceId]),
            tasks.map((task) => taskSummary(task, actor)),
            ({ createdAt, id }) => `${createdAt}/${id}`,
            request.query,
          ),
        );
      }),
    ),
  );

  app.get<{ Params: TaskPath }>("/api/v1/tasks/:taskId", (request) =>
    withTask(request, (_tx, task, actor) =>
      Effect.sync(() => taskDetail(task, actor)),
    ),
  );

  app.get<{ Params: TaskPath; Querystring: PageQuery }>(
    "/api/v1/tasks/:taskId/history",
    (request, reply) =>
      withTask(request, (_tx, task) => {
        reply.header("Cache-Control", "no-store");
        return httpEffect(() =>
          paginate(
            `task-history:${task.id}`,
            task.history,
            ({ sequence }) => String(sequence).padStart(16, "0"),
            request.query,
          ),
        );
      }),
  );

  for (const action of ["claim", "release"] as const) {
    app.post<{ Params: TaskPath }>(
      `/api/v1/tasks/:taskId/${action}`,
      (request) =>
        withTask(request, (tx, task, actor) =>
          changeTaskAssignment(tx, task, actor, action).pipe(
            Effect.map((updated) => taskDetail(updated, actor)),
          ),
        ),
    );
  }

  app.post<{ Params: TaskPath; Body: typeof TaskCompletionBody.Type }>(
    "/api/v1/tasks/:taskId/complete",
    { schema: TaskCompletionBody },
    (request, reply) =>
      Effect.gen(function* () {
        const detail = yield* completeTask(
          request.params.taskId,
          request.session.actor,
          request.body,
        ).pipe(
          Effect.provideService(Transactions, transactions),
          Effect.mapError(completionProblem),
        );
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
        return taskDetail(detail.task, detail.actor);
      }),
  );

  app.post<{ Params: TaskPath }>(
    "/api/v1/tasks/:taskId/attempts",
    (request, reply) =>
      withTask(request, (tx, task, actor) =>
        startTaskAttempt(tx, task, actor).pipe(
          Effect.map((attempt) => ({ task, attempt })),
        ),
      ).pipe(
        Effect.map(({ task, attempt }) =>
          reply
            .code(201)
            .header(
              "Location",
              `/api/v1/tasks/${task.id}/attempts/${attempt.id}`,
            )
            .send(attemptView(task, attempt)),
        ),
      ),
  );

  app.get<{ Params: TaskPath & { attemptId: string } }>(
    "/api/v1/tasks/:taskId/attempts/:attemptId",
    (request, reply) =>
      withTask(request, (_tx, task) =>
        Effect.gen(function* () {
          reply.header("Cache-Control", "no-store");
          const attempt = task.attempts.find(
            ({ id }) => id === request.params.attemptId,
          );
          if (attempt === undefined)
            return yield* Effect.fail(
              new HttpProblem(
                404,
                "attempt-not-found",
                "Task attempt not found",
              ),
            );
          return attemptView(task, attempt);
        }),
      ),
  );
}
