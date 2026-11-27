import type { IncomingMessage, ServerResponse } from "node:http";
import { Controller, Get, Inject, Post, Req, Res } from "@nestjs/common";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import {
  type LoginCredentials,
  SessionAuthentication,
} from "../auth/identity.ts";
import { HttpProblem } from "./problems.ts";
import { sessionDurationMs } from "./sessions.ts";
import { endpoint, HttpTransport } from "./transport.ts";

export type {
  LoginCredentials,
  LoginIdentityProvider,
} from "../auth/identity.ts";

@Controller("/api/v1")
export class AuthController {
  constructor(
    @Inject(SessionAuthentication)
    private readonly authentication: SessionAuthentication,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  private readonly login = endpoint<{ Body: LoginCredentials }>(
    {
      bodyLimit: 8192,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      noStore: true,
      preValidation(request) {
        const contentType = request.headers["content-type"]
          ?.split(";")[0]
          ?.trim()
          .toLowerCase();
        if (contentType !== "application/json") {
          throw new HttpProblem(
            415,
            "unsupported-media-type",
            "Login requires a JSON request",
          );
        }
      },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["username", "password"],
          properties: {
            username: {
              type: "string",
              minLength: 1,
              maxLength: maxUsernameLength,
            },
            password: {
              type: "string",
              minLength: 1,
              maxLength: maxPasswordLength,
            },
          },
        },
      },
    },
    async (request) => {
      const { actor, profile } = await this.authentication.signIn(
        request.body,
        sessionDurationMs,
      );
      request.session.regenerate(actor);
      return profile;
    },
  );

  private readonly profile = endpoint({ noStore: true }, (request) =>
    this.authentication.profile(request.session.actor),
  );

  private readonly logout = endpoint(
    { noStore: true },
    async (request, reply) => {
      await this.authentication.confirmSession(request.session.actor);
      request.session.destroy();
      reply.code(204).send();
    },
  );

  @Post("/login")
  postLogin(@Req() incoming: IncomingMessage, @Res() outgoing: ServerResponse) {
    return this.http.run(this.login, incoming, outgoing, {});
  }

  @Get("/profile")
  getProfile(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
  ) {
    return this.http.run(this.profile, incoming, outgoing, {});
  }

  @Post("/logout")
  postLogout(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
  ) {
    return this.http.run(this.logout, incoming, outgoing, {});
  }
}
