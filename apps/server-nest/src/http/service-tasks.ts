import type { IncomingMessage, ServerResponse } from "node:http";
import { Controller, Get, Inject, Param, Post, Req, Res } from "@nestjs/common";
import { ServiceTasksService } from "../services/application.ts";
import { HttpProblem } from "./problems.ts";
import { endpoint, HttpTransport } from "./transport.ts";

type ExecutionPath = { readonly executionId: string };
type AttemptPath = ExecutionPath & { readonly attemptId: string };

@Controller("/api/v1/service-tasks")
export class ServiceTasksController {
  constructor(
    @Inject(ServiceTasksService) private readonly tasks: ServiceTasksService,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  private readonly getExecution = endpoint<{ Params: ExecutionPath }>(
    { noStore: true },
    (request) =>
      this.tasks.execution(request.session.actor, request.params.executionId),
  );

  private readonly getAttempt = endpoint<{ Params: AttemptPath }>(
    { noStore: true },
    (request) =>
      this.tasks.attempt(
        request.session.actor,
        request.params.executionId,
        request.params.attemptId,
      ),
  );

  private readonly retryExecution = endpoint<{ Params: ExecutionPath }>(
    { noStore: true },
    async (request, reply) => {
      if (request.body !== undefined)
        throw new HttpProblem(
          400,
          "unexpected-body",
          "This operation takes no request body",
        );
      const { executionId } = request.params;
      const attempt = await this.tasks.retry(
        request.session.actor,
        executionId,
      );
      return reply
        .code(201)
        .header(
          "Location",
          `/api/v1/service-tasks/${executionId}/attempts/${attempt.id}`,
        )
        .send(attempt);
    },
  );

  @Get(":executionId")
  execution(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: ExecutionPath,
  ) {
    return this.http.run(this.getExecution, incoming, outgoing, params);
  }

  @Get(":executionId/attempts/:attemptId")
  attempt(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: AttemptPath,
  ) {
    return this.http.run(this.getAttempt, incoming, outgoing, params);
  }

  @Post(":executionId/attempts")
  retry(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: ExecutionPath,
  ) {
    return this.http.run(this.retryExecution, incoming, outgoing, params);
  }
}
