import { NodeRuntime } from "@effect/platform-node";
import { PersistenceError } from "@getriebe/persistence";
import { Cause, Console, Effect, Exit } from "effect";
import { StartupConfigurationError } from "./auth/bootstrap.ts";
import { loadServerConfiguration } from "./configuration.ts";
import { makeServer } from "./server.ts";

function startupMessage(error: unknown): string {
  if (
    error instanceof PersistenceError ||
    error instanceof StartupConfigurationError
  )
    return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "cause" in error &&
    error.cause instanceof PersistenceError
  )
    return error.cause.message;
  return "Could not initialize the server";
}

let listening = false;
const main = Effect.scoped(
  Effect.gen(function* () {
    const { address, options } = yield* loadServerConfiguration;
    const server = yield* makeServer(options);
    const origin = yield* server
      .listen(address)
      .pipe(
        Effect.mapError(
          () =>
            new StartupConfigurationError(
              "Could not listen on the configured address and port",
            ),
        ),
      );
    yield* Console.log(`Getriebe listening at ${origin}`);
    listening = true;
    return yield* Effect.never;
  }),
);

NodeRuntime.runMain(main, {
  disableErrorReporting: true,
  teardown(exit, done) {
    if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
      done(0);
      return;
    }
    console.error(
      listening
        ? "Getriebe could not close the server cleanly"
        : `Getriebe startup failed: ${startupMessage(Cause.squash(exit.cause))}`,
    );
    done(1);
  },
});
