import assert from "node:assert/strict";
import { PersistenceError } from "@getriebe/persistence";
import { Effect } from "effect";
import { test } from "vitest";
import { commitOutcomeScenarios } from "../../server-test/support/commit-outcome.ts";
import { json, problem } from "../../server-test/support/http-client.ts";
import { startPoolOrder } from "../../server-test/support/pool-order.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import {
  StorageConflict,
  StorageFault,
  type TransactionService,
} from "../src/persistence/transactions.ts";
import { listen, openStorage } from "./fixture.ts";

type Fault = "after-write" | "retry-known-conflict";

function faultInjection(store: TransactionService) {
  const conflicted = new StorageConflict({
    cause: new PersistenceError("conflict", "known serialization abort"),
  });
  const aborted = new StorageFault({
    cause: new PersistenceError("storage", "aborted fixture mutation"),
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
        return store.run((tx) =>
          Effect.gen(function* () {
            const result = yield* work({
              ...tx,
              get(namespace, id) {
                if (!observed && namespace === "user-tasks" && id === taskId) {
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
            if (writing && fault === "retry-known-conflict" && attempts === 1)
              return yield* Effect.fail(conflicted);
            return result;
          }),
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

commitOutcomeScenarios("Effect", async (t, storage, readTask) => {
  const store = await openStorage(storage);
  t.onTestFinished(store.close);
  const transactions: TransactionService = {
    run(work) {
      return Effect.suspend(() => {
        let counted = false;
        return store.transactions.run((tx) =>
          work({
            ...tx,
            get(namespace, id) {
              if (!counted) counted = readTask(namespace, id);
              return tx.get(namespace, id);
            },
          }),
        );
      });
    },
  };
  return listen(t, { transactions });
});
