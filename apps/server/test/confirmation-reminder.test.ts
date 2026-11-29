import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Deferred, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { test, vi } from "vitest";
import {
  type HttpClient,
  json,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { makeServer } from "../src/index.ts";
import { processTimer } from "../src/instances/timer-worker.ts";
import type { TransactionService } from "../src/persistence/transactions.ts";
import {
  defineEffectServiceHandler,
  type ServiceHandler,
} from "../src/services/handlers.ts";
import { openStorage } from "./fixture.ts";

const xml = readFileSync(
  new URL(
    "../../../packages/bpmn/fixtures/confirmation-reminder.bpmn",
    import.meta.url,
  ),
  "utf8",
);
const startTime = 1_800_000_000_000;
const due = startTime + 30_000;

const app = Effect.fn("ReminderTest.app")(function* (
  transactions: TransactionService,
  handler: ServiceHandler,
) {
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const server = yield* Scope.provide(
    makeServer({
      transactions,
      serviceHandlers: new Map([["send-reminder", handler]]),
    }),
    scope,
  );
  const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
  return { origin, close: Scope.close(scope, Exit.void) };
});

interface Task {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly scopePath?: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
  }[];
}
interface Details {
  readonly status: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly userTasks: readonly Task[];
  readonly serviceTasks: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
    readonly state: string;
    readonly scopePath: Task["scopePath"];
    readonly attempts: readonly { readonly terminateEventId?: string }[];
  }[];
}

async function complete(actor: HttpClient, task: Task) {
  const { currentAttempt } = await json<{ currentAttempt: { id: string } }>(
    await actor("POST", `/tasks/${task.id}/claim`),
  );
  await json(
    await actor("POST", `/tasks/${task.id}/complete`, {
      attemptId: currentAttempt.id,
      result: {},
    }),
  );
}

function details(admin: HttpClient, id: string) {
  return admin("GET", `/instances/${id}`).then((response) =>
    json<Details>(response),
  );
}

function indexed(transactions: TransactionService) {
  return transactions.run((tx) => {
    assert.ok(tx.timers);
    return tx.timers.list(Number.MAX_SAFE_INTEGER, 64);
  });
}

durableStorageSuite("Confirmation reminders", (storage) => {
  test.for(["early", "sent", "running"] as const)(
    "continues once after confirmation with reminder %s",
    async (mode, t) => {
      const options = await storage(t);
      let store = await openStorage(options);
      t.onTestFinished(() => store.close());
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(startTime);
          const gate = yield* Deferred.make<void>();
          let invocations = 0;
          const handler = defineEffectServiceHandler(
            { inputs: {}, outputs: { sent: "boolean" } },
            () =>
              Effect.gen(function* () {
                invocations++;
                yield* Deferred.await(gate);
                return { sent: { kind: "boolean", value: true } } as const;
              }),
          );
          if (mode !== "running") yield* Deferred.succeed(gate, undefined);
          const first = yield* app(store.transactions, handler);
          const initial = yield* Effect.promise(async () => {
            const admin = await signIn(first.origin, "admin");
            const requester = await signIn(first.origin, "requester");
            const model = await json<{ modelId: string; versionId: string }>(
              await admin("POST", "/deployments", xml),
              201,
            );
            const { id } = await json<{ id: string }>(
              await requester("POST", `/models/${model.modelId}/instances`, {
                versionId: model.versionId,
                data: {},
              }),
              201,
            );
            const { userTasks, serviceTasks } = await details(admin, id);
            const [confirmation] = userTasks;
            assert.ok(confirmation);
            assert.equal(confirmation.bpmnElementId, "confirm");
            assert.equal(
              confirmation.scopePath?.[0]?.bpmnElementId,
              "confirmation",
            );
            assert.deepEqual(serviceTasks, []);
            return { id, confirmation };
          });
          const [candidate] = yield* indexed(store.transactions);
          assert.equal(candidate?.kind, "intermediate");
          assert.equal(
            candidate.scopeExecutionId,
            initial.confirmation.scopePath?.[0]?.id,
          );
          assert.equal(candidate.dueAt, due);
          yield* TestClock.adjust(29_999);
          assert.equal(
            yield* store.transactions.run((tx) => processTimer(tx, candidate)),
            "ignored",
          );
          assert.equal(invocations, 0);
          yield* first.close;
          yield* Effect.promise(store.close);

          if (mode !== "early") yield* TestClock.adjust(1);
          store = yield* Effect.promise(() => openStorage(options));
          const second = yield* app(store.transactions, handler);
          const { admin, reviewer } = yield* Effect.promise(async () => ({
            admin: await signIn(second.origin, "admin"),
            reviewer: await signIn(second.origin, "reviewer"),
          }));
          if (mode !== "early") {
            yield* Effect.promise(() =>
              vi.waitFor(async () => {
                const state = await details(admin, initial.id);
                assert.deepEqual(state.userTasks, [initial.confirmation]);
                const [reminder] = state.serviceTasks;
                assert.equal(state.serviceTasks.length, 1);
                assert.ok(reminder);
                assert.equal(reminder.bpmnElementId, "sendReminder");
                assert.equal(
                  reminder.state,
                  mode === "sent" ? "completed" : "running",
                );
                assert.deepEqual(
                  reminder.scopePath,
                  initial.confirmation.scopePath,
                );
                assert.equal(invocations, 1);
              }),
            );
          }
          yield* Effect.promise(() => complete(reviewer, initial.confirmation));
          const outer = yield* Effect.promise(async () => {
            const state = await details(admin, initial.id);
            const [task] = state.userTasks;
            assert.equal(state.userTasks.length, 1);
            assert.ok(task);
            assert.equal(task.bpmnElementId, "recordOrder");
            assert.equal(task.scopePath, undefined);
            if (mode === "running") {
              assert.equal(state.serviceTasks[0]?.state, "withdrawn");
              assert.equal(
                state.serviceTasks[0]?.attempts[0]?.terminateEventId,
                "confirmed",
              );
            }
            assert.equal(
              state.data.reminderSent,
              mode === "sent" ? true : undefined,
            );
            return task;
          });
          if (mode === "running") yield* Deferred.succeed(gate, undefined);
          yield* TestClock.adjust(60_000);
          assert.deepEqual(yield* indexed(store.transactions), []);
          assert.equal(
            yield* store.transactions.run((tx) => processTimer(tx, candidate)),
            "ignored",
          );
          yield* second.close;
          yield* Effect.promise(store.close);

          store = yield* Effect.promise(() => openStorage(options));
          const third = yield* app(store.transactions, handler);
          yield* Effect.promise(async () => {
            const reader = await signIn(third.origin, "admin");
            const finisher = await signIn(third.origin, "reviewer");
            const state = await details(reader, initial.id);
            assert.deepEqual(state.userTasks, [outer]);
            assert.equal(state.serviceTasks.length, mode === "early" ? 0 : 1);
            assert.equal(invocations, mode === "early" ? 0 : 1);
            assert.equal(
              state.data.reminderSent,
              mode === "sent" ? true : undefined,
            );
            await complete(finisher, outer);
            assert.equal(
              (await details(reader, initial.id)).status,
              "completed",
            );
          });
        }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
      );
    },
  );
});
