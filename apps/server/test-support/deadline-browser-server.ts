import { readFileSync } from "node:fs";
import { NodeRuntime } from "@effect/platform-node";
import { Clock, Effect } from "effect";
import { makeServer } from "../src/server.ts";

const clockFile = process.env.GETRIEBE_TEST_CLOCK_FILE;
if (!clockFile)
  throw new Error("Set GETRIEBE_TEST_CLOCK_FILE to a test clock file");
const clockPath = clockFile;
const port = Number(process.env.GETRIEBE_TEST_SERVER_PORT ?? 5190);
if (!Number.isInteger(port) || port < 0 || port > 65_535)
  throw new Error("Expected a TCP port in GETRIEBE_TEST_SERVER_PORT");

function wallTime(): number {
  const text = readFileSync(clockPath, "utf8").trim();
  const value = Number(text);
  if (text === "" || !Number.isSafeInteger(value))
    throw new Error("Expected UTC epoch milliseconds in the test clock file");
  return value;
}

NodeRuntime.runMain(
  Effect.gen(function* () {
    const live = yield* Clock.Clock;
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: wallTime,
      currentTimeMillis: Effect.sync(wallTime),
      currentTimeNanosUnsafe: () => BigInt(wallTime()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(wallTime()) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) => live.sleep(duration),
    };
    yield* Effect.gen(function* () {
      const server = yield* makeServer({
        storage: {
          kind: "sqlite",
          path: process.env.GETRIEBE_TEST_SQLITE_PATH ?? ":memory:",
        },
        examples: true,
      });
      const origin = yield* server.listen({ host: "127.0.0.1", port });
      yield* Effect.logInfo(origin);
      yield* Effect.never;
    }).pipe(Effect.provideService(Clock.Clock, clock));
  }).pipe(Effect.scoped),
);
