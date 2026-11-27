import assert from "node:assert/strict";
import {
  type Persistence,
  PersistenceError,
  type StorageTransaction,
} from "@getriebe/persistence";
import { test } from "vitest";
import { json, problem } from "../../server-test/support/http-client.ts";
import { startPoolOrder } from "../../server-test/support/pool-order.ts";
import {
  durableStorageSuite,
  postgresStorage,
  postgresUrl,
} from "../../server-test/support/storage-fixture.ts";
import { listen, openStorage } from "./fixture.ts";

type Fault =
  | "after-write"
  | "retry-known-conflict"
  | "commit-lost-after-rollback"
  | "commit-lost-after-commit";

function faultInjection(store: Persistence) {
  const conflicted = new PersistenceError(
    "conflict",
    "known serialization abort",
  );
  const aborted = new PersistenceError("storage", "aborted fixture mutation");
  const uncertain = new PersistenceError(
    "commit-unknown",
    "lost fixture commit acknowledgement",
  );
  let armed: { fault: Fault; taskId: string } | undefined;
  let attempts = 0;
  const wrapped: Persistence = {
    capabilities: store.capabilities,
    close: () => store.close(),
    async transaction<T>(
      work: (tx: StorageTransaction) => T | Promise<T>,
    ): Promise<T> {
      const probe = armed;
      if (probe === undefined) return store.transaction(work);
      const { fault, taskId } = probe;
      let observed = false;
      let writing = false;
      try {
        const result = await store.transaction(async (tx) => {
          const result = await work({
            ...tx,
            get(namespace, id) {
              if (!observed && namespace === "user-tasks" && id === taskId) {
                observed = true;
                attempts++;
              }
              return tx.get(namespace, id);
            },
            async put(namespace, id, value) {
              await tx.put(namespace, id, value);
              if (observed) {
                writing = true;
                if (fault === "after-write") throw aborted;
              }
            },
          });
          if (writing && fault === "commit-lost-after-rollback") throw aborted;
          if (writing && fault === "retry-known-conflict" && attempts === 1)
            throw conflicted;
          return result;
        });
        if (writing && fault === "commit-lost-after-commit") throw uncertain;
        return result;
      } catch (error) {
        if (fault === "commit-lost-after-rollback" && error === aborted)
          throw uncertain;
        throw error;
      }
    },
  };
  return {
    store: wrapped,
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
    const faults = faultInjection(await openStorage(await storage(t)));
    t.onTestFinished(() => faults.store.close());
    const { origin } = await listen(t, { persistence: faults.store });
    const order = await startPoolOrder(origin);
    await json(await order.claim());
    const before = await snapshot(order);
    faults.arm("after-write", order.task.id);
    await problem(await order.complete(), 500, "internal-error");
    assert.equal(faults.disarm(), 1);
    assert.deepEqual(await snapshot(order), before);
  });
  test("a known abort replays once and commits a single completion event", async (t) => {
    const faults = faultInjection(await openStorage(await storage(t)));
    t.onTestFinished(() => faults.store.close());
    const { origin } = await listen(t, { persistence: faults.store });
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
      const faults = faultInjection(
        await openStorage(await postgresStorage(t)),
      );
      t.onTestFinished(() => faults.store.close());
      const { origin } = await listen(t, { persistence: faults.store });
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
