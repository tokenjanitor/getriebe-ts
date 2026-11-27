import csrf from "@fastify/csrf-protection";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { currentSession } from "./auth.ts";
import { HttpProblem, unauthorized } from "./problems.ts";

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export async function registerBrowserSession(
  app: FastifyInstance,
): Promise<void> {
  await app.register(csrf, {
    sessionPlugin: "@fastify/session",
    getToken(request) {
      const header = request.headers["x-csrf-token"];
      return typeof header === "string" ? header : undefined;
    },
  });

  app.addHook("onRequest", (request, reply, done) => {
    if (safeMethods.has(request.method)) {
      done();
      return;
    }

    const origin = request.headers.origin;
    if (origin !== undefined && origin !== originOf(request)) {
      done(
        new HttpProblem(
          403,
          "origin-not-allowed",
          "Request origin is not allowed",
        ),
      );
      return;
    }
    const isLogin =
      request.method === "POST" && request.routeOptions.url === "/api/v1/login";
    if (!isLogin && currentSession(request) === undefined) {
      done(unauthorized());
      return;
    }

    app.csrfProtection(request, reply, done);
  });

  app.get(
    "/api/v1/session/csrf",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
    },
    (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return { csrfToken: reply.generateCsrf() };
    },
  );
}

function originOf(request: FastifyRequest): string | undefined {
  try {
    return new URL(`${request.protocol}://${request.host}`).origin;
  } catch {
    return undefined;
  }
}
