import { AssignmentError, seesWorkItem } from "@getriebe/resource";
import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import type { Account } from "../auth/accounts.ts";
import {
  completionConditionProblem,
  completionConditionProblemTitle,
} from "../instances/issue-view.ts";
import {
  type StorageFailure,
  type StorageTransaction,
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
  TaskInputsChanged,
  TaskInputsMissing,
  TaskNotFound,
  visibleTask,
} from "../worklist/service.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  pageOf,
  pageQuery,
  problem,
  problemWith,
  queryParameter,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import {
  HttpProblem,
  httpEffect,
  httpFailure,
  problemDetails,
  unauthorized,
} from "./problems.ts";
import {
  TaskAttemptBody,
  TaskDetailBody,
  TaskEventBody,
  TaskSummaryBody,
} from "./task-schemas.ts";
import {
  jsonResponse,
  type QueryValue,
  type RequestContext,
} from "./transport.ts";

type TaskPath = { taskId: string };
type WorklistQuery = PageQuery & {
  roleKey?: QueryValue;
  instanceId?: QueryValue;
};

const taskPath = "/api/v1/tasks/:taskId";
const taskParams = { taskId: Schema.String };
const taskAttemptParams = { ...taskParams, attemptId: Schema.String };
const taskAttemptCreated = HttpApiSchema.WithHeaders(
  jsonSuccess(TaskAttemptBody, 201),
  { location: Schema.String },
);

export const worklistGroup = HttpApiGroup.make("worklist")
  .add(
    HttpApiEndpoint.get("list", "/api/v1/worklist", {
      query: {
        ...pageQuery,
        roleKey: queryParameter,
        instanceId: queryParameter,
      },
      success: jsonSuccess(pageOf(TaskSummaryBody)),
      error: [problem(401), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "List available User Tasks"),
    HttpApiEndpoint.get("get", taskPath, {
      params: taskParams,
      success: jsonSuccess(TaskDetailBody),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "Get a User Task and its available actions"),
    HttpApiEndpoint.get("history", `${taskPath}/history`, {
      params: taskParams,
      query: pageQuery,
      success: jsonSuccess(pageOf(TaskEventBody)),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "List audit events for a User Task"),
    HttpApiEndpoint.post("claim", `${taskPath}/claim`, {
      params: taskParams,
      success: jsonSuccess(TaskDetailBody),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Claim an unassigned role-pool task",
        description:
          "Only a current eligible member of the task’s role can claim it. If a competing claim wins, read the task again before offering an action.",
      }),
    ),
    HttpApiEndpoint.post("release", `${taskPath}/release`, {
      params: taskParams,
      success: jsonSuccess(TaskDetailBody),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "Release a claimed role-pool task"),
    HttpApiEndpoint.post("complete", `${taskPath}/complete`, {
      params: taskParams,
      payload: TaskCompletionBody,
      success: jsonSuccess(TaskDetailBody),
      // Match the data-conflict variant before the plain 409 schema.
      error: [
        problem(401),
        problem(404),
        problemWith(409, {
          taskId: Schema.String,
          attemptId: Schema.String,
        }),
        problem(409),
        problem(422),
        problem(503),
      ],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Complete a User Task with the current attempt",
        description:
          "Only the eligible assignee can complete the task. Submit the current `attemptId` and a result that matches its output schema. On `commit-unknown`, read that exact attempt before resubmitting. On `data-conflict`, create a fresh attempt and show its inputs before asking for a new result.",
      }),
    ),
    HttpApiEndpoint.post("startAttempt", `${taskPath}/attempts`, {
      params: taskParams,
      success: taskAttemptCreated,
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "Open a fresh attempt for a User Task"),
    HttpApiEndpoint.get("getAttempt", `${taskPath}/attempts/:attemptId`, {
      params: taskAttemptParams,
      success: jsonSuccess(TaskAttemptBody),
      error: [problem(401), problem(404), problem(409), problem(503)],
    }).annotate(OpenApi.Summary, "Get an exact attempt for a User Task"),
  )
  .middleware(BrowserGuard);

const api = HttpApi.make(apiIdentifier).add(worklistGroup);

type WorklistFailure =
  | HttpProblem
  | StorageFailure
  | TaskNotFound
  | AssignmentError
  | AttemptNotCurrent
  | TaskAttemptUnneeded
  | TaskInputsMissing
  | TaskInputsChanged;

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
  if (error instanceof TaskInputsChanged)
    return new HttpProblem(
      409,
      "data-conflict",
      "The original review inputs have changed",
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
    case "DeadlineOutOfRange":
      return new HttpProblem(
        422,
        "task-deadline-out-of-range",
        "The task deadline is outside the supported UTC range",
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

export function worklistHandlers(transactions: TransactionService) {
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

  const changeAssignment = (action: "claim" | "release") =>
    browserHandler((request: RequestContext<{ Params: TaskPath }>) =>
      withTask(request, (tx, task, actor) =>
        changeTaskAssignment(tx, task, actor, action).pipe(
          Effect.map((updated) => taskDetail(updated, actor)),
        ),
      ),
    );

  return HttpApiBuilder.group(api, "worklist", (group) =>
    group
      .handle(
        "list",
        browserHandler(
          (request: RequestContext<{ Querystring: WorklistQuery }>) =>
            withActor(request, (tx, actor) =>
              Effect.gen(function* () {
                const { roleKey, instanceId } = request.query;
                if (
                  (roleKey !== undefined && typeof roleKey !== "string") ||
                  (instanceId !== undefined && typeof instanceId !== "string")
                ) {
                  return yield* Effect.fail(
                    new HttpProblem(
                      400,
                      "invalid-filter",
                      "Invalid worklist filter",
                    ),
                  );
                }
                const resourceActor = taskActor(actor);
                const tasks = (yield* listTasks(tx)).filter(
                  (task) =>
                    seesWorkItem(task, resourceActor) &&
                    (roleKey === undefined || task.role?.key === roleKey) &&
                    (instanceId === undefined ||
                      task.instanceId === instanceId),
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
        ),
      )
      .handle(
        "get",
        browserHandler((request: RequestContext<{ Params: TaskPath }>) =>
          withTask(request, (_tx, task, actor) =>
            Effect.sync(() => taskDetail(task, actor)),
          ),
        ),
      )
      .handle(
        "history",
        browserHandler(
          (
            request: RequestContext<{
              Params: TaskPath;
              Querystring: PageQuery;
            }>,
          ) =>
            withTask(request, (_tx, task) =>
              httpEffect(() =>
                paginate(
                  `task-history:${task.id}`,
                  task.history,
                  ({ sequence }) => String(sequence).padStart(16, "0"),
                  request.query,
                ),
              ),
            ),
        ),
      )
      .handleRaw("claim", changeAssignment("claim"))
      .handleRaw("release", changeAssignment("release"))
      .handleRaw(
        "complete",
        browserHandler(
          (
            request: RequestContext<{
              Params: TaskPath;
              Body: typeof TaskCompletionBody.Type;
            }>,
          ) =>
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
                return yield* jsonResponse(
                  problemDetails(
                    422,
                    "invalid-task-recipient",
                    "A task recipient could not be resolved",
                  ),
                  { status: 422, contentType: "application/problem+json" },
                );
              }
              if (detail.status === "completion-condition-error") {
                return yield* jsonResponse(
                  problemDetails(
                    422,
                    completionConditionProblem,
                    completionConditionProblemTitle,
                  ),
                  { status: 422, contentType: "application/problem+json" },
                );
              }
              if (detail.status === "data-conflict") {
                return yield* jsonResponse(
                  {
                    ...problemDetails(
                      409,
                      "data-conflict",
                      "Process data changed after this attempt started",
                    ),
                    taskId: request.params.taskId,
                    attemptId: request.body.attemptId,
                  },
                  { status: 409, contentType: "application/problem+json" },
                );
              }
              return taskDetail(detail.task, detail.actor);
            }),
          { schema: TaskCompletionBody },
        ),
      )
      .handleRaw(
        "startAttempt",
        browserHandler((request: RequestContext<{ Params: TaskPath }>) =>
          withTask(request, (tx, task, actor) =>
            startTaskAttempt(tx, task, actor).pipe(
              Effect.map((attempt) =>
                HttpApiSchema.withHeaders({
                  body: attemptView(task, attempt),
                  headers: {
                    location: `/api/v1/tasks/${task.id}/attempts/${attempt.id}`,
                  },
                }),
              ),
            ),
          ),
        ),
      )
      .handle(
        "getAttempt",
        browserHandler(
          (
            request: RequestContext<{
              Params: TaskPath & { attemptId: string };
            }>,
          ) =>
            withTask(request, (_tx, task) =>
              Effect.gen(function* () {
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
        ),
      ),
  );
}
