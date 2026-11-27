import assert from "node:assert/strict";
import {
  type Persistence,
  PersistenceError,
  type StorageTransaction,
} from "@getriebe/persistence";
import { test } from "vitest";
import { commitOutcomeSuite } from "../../server-test/support/commit-outcome.ts";
import { json, problem } from "../../server-test/support/http-client.ts";
import { startPoolOrder } from "../../server-test/support/pool-order.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { listen, openStorage } from "../test-support/server-fixture.ts";

function faultInjection(store: Persistence) {
  const aborted = new PersistenceError("storage", "aborted fixture mutation");
  let taskId: string | undefined;
  let attempts = 0;
  const wrapped: Persistence = {
    capabilities: store.capabilities,
    close: () => store.close(),
    async transaction<T>(
      work: (tx: StorageTransaction) => T | Promise<T>,
    ): Promise<T> {
      const target = taskId;
      if (target === undefined) return store.transaction(work);
      let observed = false;
      return store.transaction((tx) =>
        work({
          ...tx,
          get(namespace, id) {
            if (!observed && namespace === "user-tasks" && id === target) {
              observed = true;
              attempts++;
            }
            return tx.get(namespace, id);
          },
          async put(namespace, id, value) {
            await tx.put(namespace, id, value);
            if (observed) throw aborted;
          },
        }),
      );
    },
  };
  return {
    store: wrapped,
    arm(id: string) {
      taskId = id;
    },
    disarm() {
      taskId = undefined;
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
    const faults = faultInjection(await openStorage(await storage(t)));
    t.onTestFinished(() => faults.store.close());
    const { origin } = await listen(t, { persistence: faults.store });
    const order = await startPoolOrder(origin);
    await json(await order.claim());
    const before = await snapshot(order);
    faults.arm(order.task.id);
    await problem(await order.complete(), 500, "internal-error");
    assert.equal(faults.disarm(), 1);
    assert.deepEqual(await snapshot(order), before);
  });
});

commitOutcomeSuite("Fastify", listen);
