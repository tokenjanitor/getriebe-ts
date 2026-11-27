import { PersistenceError } from "@getriebe/persistence";
import { Effect } from "effect";
import type { StorageFailure } from "../persistence/transactions.ts";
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

export function internalProblem(): HttpProblem {
  return new HttpProblem(500, "internal-error", "Internal server error");
}

export function toProblem(error: unknown): HttpProblem {
  if (error instanceof HttpProblem) return error;
  if (error instanceof RecipientResolutionError) {
    return new HttpProblem(422, error.code, error.message);
  }
  if (error instanceof PersistenceError) {
    switch (error.code) {
      case "conflict":
        return new HttpProblem(
          409,
          "storage-conflict",
          "The operation conflicted with another transaction",
        );
      case "unavailable":
        return new HttpProblem(
          503,
          "storage-unavailable",
          "Storage unavailable",
        );
      case "commit-unknown":
        return new HttpProblem(
          503,
          "commit-unknown",
          "The outcome of the operation is unknown",
        );
      default:
        break;
    }
  }
  return internalProblem();
}

export function httpFailure(error: StorageFailure | HttpProblem): HttpProblem {
  return error instanceof HttpProblem ? error : toProblem(error.cause);
}

export function httpEffect<A>(run: () => A): Effect.Effect<A, HttpProblem> {
  return Effect.try({ try: run, catch: (cause) => cause }).pipe(
    Effect.catch((cause) =>
      cause instanceof HttpProblem ? Effect.fail(cause) : Effect.die(cause),
    ),
  );
}
