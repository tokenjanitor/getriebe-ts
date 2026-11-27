import assert from "node:assert/strict";
import { PersistenceError } from "@getriebe/persistence";
import { Effect } from "effect";
import { test } from "vitest";
import { json, problem } from "../../server-test/support/http-client.ts";
import { startPoolOrder } from "../../server-test/support/pool-order.ts";
import {
  durableStorageSuite,
  postgresStorage,
  postgresUrl,
} from "../../server-test/support/storage-fixture.ts";
import {
  CommitUnknown,
  StorageConflict,
  StorageFault,
  type TransactionService,
} from "../src/persistence/transactions.ts";
import { listen, openStorage } from "./fixture.ts";

type Fault =
  | "after-write"
  | "retry-known-conflict"
  | "commit-lost-after-rollback"
  | "commit-lost-after-commit";

function faultInjection(store: TransactionService) {
  const conflicted = new StorageConflict({
    cause: new PersistenceError("conflict", "known serialization abort"),
  });
  const aborted = new StorageFault({
    cause: new PersistenceError("storage", "aborted fixture mutation"),
  });
  const uncertain = new CommitUnknown({
    cause: new PersistenceError(
      "commit-unknown",
      "lost fixture commit acknowledgement",
    ),
  });
  let armed: { fault: Fault; taskId: string } | undefined;
  let attempts = 0;
  const transactions: TransactionService = {
    run(work) {
      return Effect.suspend(() => {
        const probe = armed;
        if (probe === undefined) return store.run(work);
        const { fault, taskId } = probe;
        let observed = false;
        let writing = false;
        return store
          .run((tx) =>
            Effect.gen(function* () {
              const result = yield* work({
                ...tx,
                get(namespace, id) {
                  if (
                    !observed &&
                    namespace === "user-tasks" &&
                    id === taskId
                  ) {
                    observed = true;
                    attempts++;
                  }
                  return tx.get(namespace, id);
                },
                put(namespace, id, value) {
                  return tx.put(namespace, id, value).pipe(
                    Effect.flatMap(() => {
                      if (!observed) return Effect.void;
                      writing = true;
                      return fault === "after-write"
                        ? Effect.fail(aborted)
                        : Effect.void;
                    }),
                  );
                },
              });
              if (writing && fault === "commit-lost-after-rollback")
                return yield* Effect.fail(aborted);
              if (writing && fault === "retry-known-conflict" && attempts === 1)
                return yield* Effect.fail(conflicted);
              return result;
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              fault === "commit-lost-after-rollback" && error === aborted
                ? uncertain
                : error,
            ),
            Effect.flatMap((result) =>
              writing && fault === "commit-lost-after-commit"
                ? Effect.fail(uncertain)
                : Effect.succeed(result),
            ),
          );
      });
    },
  };
  return {
    transactions,
    arm(fault: Fault, taskId: string) {
      armed = { fault, taskId };
    },
    disarm() {
      armed = undefined;
      return attempts;
    },
  };
}

async function snapshot(order: Awaited<ReturnType<typeof startPoolOrder>>) {
  return {
    task: await json(await order.admin("GET", order.taskPath)),
    attempt: await json(await order.admin("GET", order.attemptPath)),
    process: await json(await order.admin("GET", order.instancePath)),
    history: await order.history(),
  };
}

durableStorageSuite("HTTP transaction rollback", (storage) => {
  test("a write followed by an error leaves task, attempt, data, workflow and audit unchanged", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(() => store.close());
    const faults = faultInjection(store.transactions);
    const { origin } = await listen(t, { transactions: faults.transactions });
    const order = await startPoolOrder(origin);
    await json(await order.claim());
    const before = await snapshot(order);
    faults.arm("after-write", order.task.id);
    await problem(await order.complete(), 500, "internal-error");
    assert.equal(faults.disarm(), 1);
    assert.deepEqual(await snapshot(order), before);
  });
  test("a known abort replays once and commits a single completion event", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(() => store.close());
    const faults = faultInjection(store.transactions);
    const { origin } = await listen(t, { transactions: faults.transactions });
    const order = await startPoolOrder(origin);
    await json(await order.claim());
    faults.arm("retry-known-conflict", order.task.id);
    await json(await order.complete());
    assert.equal(faults.disarm(), 2);
    assert.deepEqual(
      (await order.history()).map(({ event }) => event),
      ["created", "claimed", "completed"],
    );
  });
});

for (const fault of [
  "commit-lost-after-rollback",
  "commit-lost-after-commit",
] as const) {
  test.skipIf(!postgresUrl)(
    `a lost commit acknowledgement is returned once with atomic state (${fault})`,
    async (t) => {
      const store = await openStorage(await postgresStorage(t));
      t.onTestFinished(() => store.close());
      const faults = faultInjection(store.transactions);
      const { origin } = await listen(t, { transactions: faults.transactions });
      const order = await startPoolOrder(origin);
      await json(await order.claim());
      const before = await snapshot(order);
      faults.arm(fault, order.task.id);
      await problem(await order.complete(), 503, "commit-unknown");
      assert.equal(faults.disarm(), 1);
      if (fault === "commit-lost-after-rollback") {
        assert.deepEqual(await snapshot(order), before);
      } else {
        const process = await json<{ status: string; data: unknown }>(
          await order.admin("GET", order.instancePath),
        );
        assert.equal(process.status, "completed");
        assert.deepEqual(process.data, { amount: "23", approved: true });
        const task = await json<{ state: string; result: unknown }>(
          await order.admin("GET", order.taskPath),
        );
        assert.deepEqual(
          [task.state, task.result],
          ["completed", { approved: true }],
        );
        const attempt = await json<{ state: string; result: unknown }>(
          await order.admin("GET", order.attemptPath),
        );
        assert.deepEqual(
          [attempt.state, attempt.result],
          ["completed", { approved: true }],
        );
        assert.deepEqual(
          (await order.history()).map(({ event }) => event),
          ["created", "claimed", "completed"],
        );
      }
    },
  );
}
