import type { IncomingMessage, ServerResponse } from "node:http";
import { Controller, Get, Inject, Req, Res } from "@nestjs/common";
import { hasInitialized } from "../auth/bootstrap.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import { endpoint, HttpTransport } from "./transport.ts";

const csrf = endpoint(
  { config: { rateLimit: { max: 60, timeWindow: "1 minute" } }, noStore: true },
  (request) => ({
    csrfToken: request.session.csrfToken(),
  }),
);

@Controller()
export class InfrastructureController {
  private readonly readiness = endpoint(
    { noStore: true },
    async (_request, reply) => {
      let ready: boolean;
      try {
        ready = await this.runtime.persistence.transaction(hasInitialized);
      } catch {
        ready = false;
      }
      reply.code(ready ? 200 : 503);
      return { ready };
    },
  );

  constructor(
    @Inject(serverRuntime) private readonly runtime: ServerRuntime,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  @Get("/api/v1/health/ready")
  ready(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.http.run(this.readiness, request, response, {});
  }

  @Get("/api/v1/session/csrf")
  csrf(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.http.run(csrf, request, response, {});
  }
}
