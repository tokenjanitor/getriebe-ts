import { PersistenceError } from "@getriebe/persistence";
import type { FastifyInstance, FastifyReply } from "fastify";
import { RecipientResolutionError } from "../worklist/recipient.ts";

export class HttpProblem extends Error {
  readonly status: number;
  readonly kind: string;

  constructor(status: number, kind: string, title: string) {
    super(title);
    this.status = status;
    this.kind = kind;
  }
}

export function unauthorized(): HttpProblem {
  return new HttpProblem(
    401,
    "authentication-required",
    "Authentication required",
  );
}

export function problemDetails(status: number, kind: string, title: string) {
  return {
    type: `https://tokenjanitor.github.io/getriebe/problems/${kind}`,
    title,
    status,
  };
}

function send(
  reply: FastifyReply,
  status: number,
  kind: string,
  title: string,
): void {
  void reply
    .code(status)
    .type("application/problem+json")
    .send(problemDetails(status, kind, title));
}

export function registerProblems(app: FastifyInstance): void {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof RecipientResolutionError) {
      send(reply, 422, error.code, error.message);
      return;
    }
    if (error instanceof HttpProblem) {
      send(reply, error.status, error.kind, error.message);
      return;
    }
    if (error instanceof PersistenceError) {
      switch (error.code) {
        case "conflict":
          send(
            reply,
            409,
            "storage-conflict",
            "The operation conflicted with another transaction",
          );
          return;
        case "unavailable":
          send(reply, 503, "storage-unavailable", "Storage unavailable");
          return;
        case "commit-unknown":
          send(
            reply,
            503,
            "commit-unknown",
            "The outcome of the operation is unknown",
          );
          return;
        default:
          break;
      }
    }

    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "FST_CSRF_MISSING_SECRET" ||
        error.code === "FST_CSRF_INVALID_TOKEN")
    ) {
      send(reply, 403, "invalid-csrf-token", "A valid CSRF token is required");
      return;
    }

    if (
      error instanceof Error &&
      "statusCode" in error &&
      typeof error.statusCode === "number"
    ) {
      switch (error.statusCode) {
        case 400:
          send(reply, 400, "invalid-request", "Invalid request");
          return;
        case 413:
          send(reply, 413, "payload-too-large", "Request body is too large");
          return;
        case 415:
          send(
            reply,
            415,
            "unsupported-media-type",
            "Unsupported request media type",
          );
          return;
        case 429:
          send(reply, 429, "too-many-requests", "Too many requests");
          return;
        default:
          break;
      }
    }

    send(reply, 500, "internal-error", "Internal server error");
  });
  app.setNotFoundHandler((_request, reply) => {
    send(reply, 404, "not-found", "Resource not found");
  });
}
