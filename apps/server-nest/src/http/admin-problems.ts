import type { IncomingMessage, ServerResponse } from "node:http";
import { Controller, Get, Inject, Req, Res } from "@nestjs/common";
import { AdminProblemsService } from "../services/admin-problems.ts";
import type { PageQuery } from "./pagination.ts";
import { endpoint, HttpTransport } from "./transport.ts";

@Controller("/api/v1/admin")
export class AdminProblemsController {
  constructor(
    @Inject(AdminProblemsService)
    private readonly problems: AdminProblemsService,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  private readonly list = endpoint<{ Querystring: PageQuery }>(
    { noStore: true },
    (request) => this.problems.list(request.session.actor, request.query),
  );

  @Get("problems")
  listProblems(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
  ) {
    return this.http.run(this.list, incoming, outgoing, {});
  }
}
