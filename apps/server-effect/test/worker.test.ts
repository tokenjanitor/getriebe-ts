import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { Persistence } from "@getriebe/persistence";
import { test } from "vitest";
import {
  type HttpClient,
  json,
  signIn,
} from "../../server-test/support/http-client.ts";
import { serviceDispatchSuite } from "../../server-test/support/service-dispatch.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { createServer, defineServiceHandler } from "../src/index.ts";
import { openStorage } from "./fixture.ts";

interface Execution {
  readonly id: string;
  readonly state: string;
  readonly attempts: readonly { readonly id: string; readonly state: string }[];
}
interface Instance {
  readonly serviceTasks: readonly Execution[];
}

async function state(client: HttpClient, process: string, expected: string) {
  const until = Date.now() + 5000;
  let execution: Execution | undefined;
  do {
    execution = (
      await json<Instance>(await client("GET", `/instances/${process}`))
    ).serviceTasks[0];
    if (execution?.state === expected) return execution;
    await delay(20);
  } while (Date.now() < until);
  throw new Error(
    `Expected service state ${expected}, saw ${execution?.state}`,
  );
}

async function parallelModelId(client: HttpClient) {
  const { items } = await json<{
    items: readonly {
      readonly id: string;
      readonly bpmnIdentity: { readonly processId: string };
    }[];
  }>(await client("GET", "/models"));
  const model = items.find(
    ({ bpmnIdentity }) => bpmnIdentity.processId === "parallelReview",
  );
  assert.ok(model);
  return model.id;
}

async function start(client: HttpClient, modelId: string, amount: string) {
  return json<{ id: string }>(
    await client("POST", `/models/${modelId}/instances`, {
      data: { amount },
    }),
    201,
  );
}

durableStorageSuite("Effect scope and service dispatch", (storage) => {
  test("shutdown leaves queued work runnable and an interrupted call requires explicit retry", async (t) => {
    const blocked = Promise.withResolvers<void>();
    const occupied = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const calls: string[] = [];
    let lateCalls = 0;
    const handler = defineServiceHandler(
      { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
      async ({ amount }) => {
        calls.push(amount.value);
        if (calls.length === 4) occupied.resolve();
        if (calls.length <= 4) {
          await blocked.promise;
          lateCalls++;
          if (lateCalls === 4) late.resolve();
        }
        return { eligible: { kind: "boolean", value: true } };
      },
    );
    const options = {
      storage: await storage(t),
      examples: true,
      serviceHandlers: new Map([["check-amount", handler]]),
    };
    const app = await createServer(options);
    t.onTestFinished(async () => {
      blocked.resolve();
      await app.close();
    });
    const admin = await signIn(
      await app.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    const model = await parallelModelId(admin);
    const { id } = await start(admin, model, "40");
    const running = await state(admin, id, "running");
    const otherInterrupted: string[] = [];
    for (const amount of ["41", "42", "43"]) {
      const next = await start(admin, model, amount);
      await state(admin, next.id, "running");
      otherInterrupted.push(next.id);
    }
    await occupied.promise;
    const pending = await start(admin, model, "44");
    await state(admin, pending.id, "waiting");
    assert.deepEqual(calls, ["40", "41", "42", "43"]);
    await app.close();

    const reopened = await createServer(options);
    t.onTestFinished(() => reopened.close());
    const after = await signIn(
      await reopened.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    await state(after, pending.id, "completed");
    const unknown = await state(after, id, "unknown");
    assert.equal(unknown.id, running.id);
    for (const process of otherInterrupted)
      assert.equal((await state(after, process, "unknown")).attempts.length, 1);
    assert.deepEqual(calls, ["40", "41", "42", "43", "44"]);
    blocked.resolve();
    await late.promise;
    const old = unknown.attempts[0];
    assert.ok(old);
    const attemptPath = `/service-tasks/${unknown.id}/attempts`;
    const oldAttempt = await json(
      await after("GET", `${attemptPath}/${old.id}`),
    );
    await json(await after("POST", attemptPath), 201);
    const completed = await state(after, id, "completed");
    assert.deepEqual(calls, ["40", "41", "42", "43", "44", "40"]);
    assert.equal(completed.attempts.length, 2);
    assert.deepEqual(
      await json(await after("GET", `${attemptPath}/${old.id}`)),
      oldAttempt,
    );
  });

  test("shutdown drains a result transaction before reconciling interrupted attempts", async (t) => {
    const storageOptions = await storage(t);
    const store = await openStorage(storageOptions);
    const handling = Promise.withResolvers<void>();
    const enteredWrite = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    let completing = false;
    let concurrentTransactions = 0;
    const persistence: Persistence = {
      ...store,
      transaction(work) {
        if (completing) concurrentTransactions++;
        return store.transaction((tx) =>
          work({
            ...tx,
            async put(namespace, id, value) {
              await tx.put(namespace, id, value);
              if (
                namespace !== "service-executions" ||
                !value ||
                typeof value !== "object" ||
                !("execution" in value) ||
                typeof value.execution !== "string"
              )
                return;
              const execution = JSON.parse(value.execution) as Execution;
              if (execution.attempts.at(-1)?.state !== "completed") return;
              completing = true;
              enteredWrite.resolve();
              await releaseWrite.promise;
              completing = false;
            },
          }),
        );
      },
    };
    const handler = defineServiceHandler(
      { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
      async () => {
        await handling.promise;
        return { eligible: { kind: "boolean", value: true } };
      },
    );
    const app = await createServer({
      persistence,
      examples: true,
      serviceHandlers: new Map([["check-amount", handler]]),
    });
    t.onTestFinished(async () => {
      handling.resolve();
      releaseWrite.resolve();
      await app.close();
      await store.close();
    });
    const admin = await signIn(
      await app.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    const { id } = await start(admin, await parallelModelId(admin), "40");
    await state(admin, id, "running");
    handling.resolve();
    await enteredWrite.promise;

    const closing = app.close();
    let closed = false;
    void closing.then(
      () => {
        closed = true;
      },
      () => {
        closed = true;
      },
    );
    try {
      // Wait past the grace period while the database transaction remains open.
      await delay(700);
      assert.equal(closed, false);
      assert.equal(concurrentTransactions, 0);
    } finally {
      releaseWrite.resolve();
    }
    await closing;
    await store.close();

    const reopened = await createServer({ storage: storageOptions });
    t.onTestFinished(() => reopened.close());
    const after = await signIn(
      await reopened.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    const completed = await state(after, id, "completed");
    assert.equal(completed.attempts.length, 1);
    const attempt = completed.attempts[0];
    assert.ok(attempt);
    assert.deepEqual(
      (
        await json<{ result: unknown }>(
          await after(
            "GET",
            `/service-tasks/${completed.id}/attempts/${attempt.id}`,
          ),
        )
      ).result,
      { eligible: true },
    );
    assert.deepEqual(
      (await json<{ data: unknown }>(await after("GET", `/instances/${id}`)))
        .data,
      { amount: "40", eligible: true },
    );
  });
});

serviceDispatchSuite("Effect", async (options) => {
  const app = await createServer(options);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return { origin, close: () => app.close() };
});
