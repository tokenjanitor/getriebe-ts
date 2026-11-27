import type { IncomingMessage, ServerResponse } from "node:http";
import { Controller, Get, Inject, Param, Post, Req, Res } from "@nestjs/common";
import {
  type WorklistQuery,
  WorklistService,
} from "../worklist/application.ts";
import type { TaskCompletionRequest } from "../worklist/service.ts";
import type { PageQuery } from "./pagination.ts";
import { HttpProblem, problemDetails } from "./problems.ts";
import { endpoint, HttpTransport } from "./transport.ts";

type TaskPath = { taskId: string };
type AttemptPath = TaskPath & { attemptId: string };

@Controller("/api/v1")
export class WorklistController {
  constructor(
    @Inject(WorklistService) private readonly tasks: WorklistService,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  private readonly list = endpoint<{ Querystring: WorklistQuery }>(
    {},
    (request) => this.tasks.list(request.session.actor, request.query),
  );
  private readonly detail = endpoint<{ Params: TaskPath }>({}, (request) =>
    this.tasks.detail(request.session.actor, request.params.taskId),
  );
  private readonly history = endpoint<{
    Params: TaskPath;
    Querystring: PageQuery;
  }>({ noStore: true }, (request) =>
    this.tasks.history(
      request.session.actor,
      request.params.taskId,
      request.query,
    ),
  );
  private readonly claim = endpoint<{ Params: TaskPath }>({}, (request) =>
    this.tasks.claim(request.session.actor, request.params.taskId),
  );
  private readonly release = endpoint<{ Params: TaskPath }>({}, (request) =>
    this.tasks.release(request.session.actor, request.params.taskId),
  );
  private readonly complete = endpoint<{
    Params: TaskPath;
    Body: TaskCompletionRequest;
  }>(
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
      const { taskId } = request.params;
      const { attemptId } = request.body;
      const result = await this.tasks.complete(
        request.session.actor,
        taskId,
        request.body,
      );
      switch (result.status) {
        case "accepted":
          return result.detail;
        case "invalid-task-recipient":
          throw new HttpProblem(
            422,
            "invalid-task-recipient",
            "A task recipient could not be resolved",
          );
        case "data-conflict":
          return reply
            .code(409)
            .type("application/problem+json")
            .send({
              ...problemDetails(
                409,
                "data-conflict",
                "Process data changed after this attempt started",
              ),
              taskId,
              attemptId,
            });
      }
    },
  );
  private readonly startAttempt = endpoint<{ Params: TaskPath }>(
    {},
    async (request, reply) => {
      const { taskId } = request.params;
      const attempt = await this.tasks.startAttempt(
        request.session.actor,
        taskId,
      );
      return reply
        .code(201)
        .header("Location", `/api/v1/tasks/${taskId}/attempts/${attempt.id}`)
        .send(attempt);
    },
  );
  private readonly getAttempt = endpoint<{ Params: AttemptPath }>(
    { noStore: true },
    (request) =>
      this.tasks.attempt(
        request.session.actor,
        request.params.taskId,
        request.params.attemptId,
      ),
  );

  @Get("worklist")
  listWork(@Req() incoming: IncomingMessage, @Res() outgoing: ServerResponse) {
    return this.http.run(this.list, incoming, outgoing, {});
  }

  @Get("tasks/:taskId")
  task(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: TaskPath,
  ) {
    return this.http.run(this.detail, incoming, outgoing, params);
  }

  @Get("tasks/:taskId/history")
  taskHistory(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: TaskPath,
  ) {
    return this.http.run(this.history, incoming, outgoing, params);
  }

  @Post("tasks/:taskId/claim")
  claimTask(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: TaskPath,
  ) {
    return this.http.run(this.claim, incoming, outgoing, params);
  }

  @Post("tasks/:taskId/release")
  releaseTask(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: TaskPath,
  ) {
    return this.http.run(this.release, incoming, outgoing, params);
  }

  @Post("tasks/:taskId/complete")
  completeTask(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: TaskPath,
  ) {
    return this.http.run(this.complete, incoming, outgoing, params);
  }

  @Post("tasks/:taskId/attempts")
  createAttempt(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: TaskPath,
  ) {
    return this.http.run(this.startAttempt, incoming, outgoing, params);
  }

  @Get("tasks/:taskId/attempts/:attemptId")
  attempt(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: AttemptPath,
  ) {
    return this.http.run(this.getAttempt, incoming, outgoing, params);
  }
}
