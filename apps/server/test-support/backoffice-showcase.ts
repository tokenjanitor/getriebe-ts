import assert from "node:assert/strict";
import { NodeRuntime } from "@effect/platform-node";
import { Clock, Effect } from "effect";
import { json, signIn } from "../../server-test/support/http-client.ts";
import { demoServiceHandlers } from "../src/demo.ts";
import { makeServer } from "../src/index.ts";
import {
  type ServiceHandler,
  ServiceInvocationError,
} from "../src/services/handlers.ts";

const port = Number(process.env.GETRIEBE_SHOWCASE_SERVER_PORT ?? 5190);
if (!Number.isInteger(port) || port < 0 || port > 65_535)
  throw new Error("Expected a TCP port in GETRIEBE_SHOWCASE_SERVER_PORT");

const failed = new Set<string>();
const standard = demoServiceHandlers.get("check-amount");
assert.ok(standard);
const checkAmount: ServiceHandler = {
  ...standard,
  invoke(inputs, context) {
    const amount = inputs.amount;
    const { executionId } = context;
    if (
      amount?.kind === "decimal" &&
      amount.value === "713.95" &&
      !failed.has(executionId)
    ) {
      failed.add(executionId);
      return Effect.fail(
        new ServiceInvocationError({
          cause: new Error(
            "The demo amount check failed before making any external call",
          ),
        }),
      );
    }
    return standard.invoke(inputs, context);
  },
};

NodeRuntime.runMain(
  Effect.gen(function* () {
    const live = yield* Clock.Clock;
    const hour = 3_600_000;
    let offset = -27 * hour;
    const now = () => live.currentTimeMillisUnsafe() + offset;
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: now,
      currentTimeMillis: Effect.sync(now),
      currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) => live.sleep(duration),
    };
    yield* Effect.gen(function* () {
      const server = yield* makeServer({
        examples: true,
        storage: { kind: "sqlite", path: ":memory:" },
        serviceHandlers: new Map([["check-amount", checkAmount]]),
      });
      const origin = yield* server.listen({ host: "127.0.0.1", port });
      yield* Effect.promise(async () => {
        const admin = await signIn(origin, "admin");
        const models = await json<{
          items: { id: string; bpmnIdentity: { processId: string } }[];
        }>(await admin("GET", "/models"));
        const model = models.items.find(
          ({ bpmnIdentity }) => bpmnIdentity.processId === "parallelReview",
        );
        assert.ok(model);
        for (const [hours, amounts] of [
          [27, ["125", "320"]],
          [5, ["225", "450", "620"]],
          [0, ["1250", "713.95"]],
        ] as const) {
          offset = -hours * hour;
          const requester = await signIn(origin, "requester");
          for (const amount of amounts) {
            await json(
              await requester("POST", `/models/${model.id}/instances`, {
                data: { amount },
              }),
              201,
            );
          }
        }
      });
      yield* Effect.logInfo(`Backoffice showcase ready at ${origin}`);
      yield* Effect.never;
    }).pipe(Effect.provideService(Clock.Clock, clock));
  }).pipe(Effect.scoped),
);
