import type { ServerResponse } from "node:http";
import { PersistenceError } from "@getriebe/persistence";
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
} from "@nestjs/common";
import { RecipientResolutionError } from "../worklist/recipient.ts";

export class HttpProblem extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    title: string,
  ) {
    super(title);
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

const databaseProblems = {
  conflict: new HttpProblem(
    409,
    "storage-conflict",
    "The operation conflicted with another transaction",
  ),
  unavailable: new HttpProblem(
    503,
    "storage-unavailable",
    "Storage unavailable",
  ),
  "commit-unknown": new HttpProblem(
    503,
    "commit-unknown",
    "The outcome of the operation is unknown",
  ),
} as const;

export function toProblem(error: unknown): HttpProblem {
  if (error instanceof HttpProblem) return error;
  if (error instanceof RecipientResolutionError)
    return new HttpProblem(422, error.code, error.message);
  if (error instanceof PersistenceError) {
    switch (error.code) {
      case "conflict":
      case "unavailable":
      case "commit-unknown":
        return databaseProblems[error.code];
    }
  }
  if (error instanceof HttpException) {
    switch (error.getStatus()) {
      case 400:
        return new HttpProblem(400, "invalid-request", "Invalid request");
      case 404:
        return new HttpProblem(404, "not-found", "Resource not found");
    }
  }
  return new HttpProblem(500, "internal-error", "Internal server error");
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<ServerResponse>();
    if (response.writableEnded) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const problem = toProblem(error);
    response.statusCode = problem.status;
    response.setHeader("Content-Type", "application/problem+json");
    response.end(
      JSON.stringify(
        problemDetails(problem.status, problem.kind, problem.message),
      ),
    );
  }
}
