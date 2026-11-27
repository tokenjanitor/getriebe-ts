import type { FastifyInstance } from "fastify";
import { HttpProblem } from "./problems.ts";

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export function registerBaselineOriginCheck(app: FastifyInstance): void {
  app.addHook("onRequest", async (request) => {
    const origin = request.headers.origin;
    if (safeMethods.has(request.method) || origin === undefined) {
      return;
    }

    let localOrigin: string;
    try {
      localOrigin = new URL(`${request.protocol}://${request.host}`).origin;
    } catch {
      throw new HttpProblem(
        403,
        "origin-not-allowed",
        "Request origin is not allowed",
      );
    }
    if (origin !== localOrigin) {
      throw new HttpProblem(
        403,
        "origin-not-allowed",
        "Request origin is not allowed",
      );
    }
  });
}
