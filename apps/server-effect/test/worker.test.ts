import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "vitest";
import {
  type HttpClient,
  json,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { createServer, defineServiceHandler } from "../src/index.ts";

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

durableStorageSuite("Effect scope and service dispatch", (storage) => {
  test("shutdown marks a running handler unknown and only a new request retries it", async (t) => {
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    let calls = 0;
    const handler = defineServiceHandler(
      { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
      async () => {
        calls++;
        if (calls === 1) {
          entered.resolve();
          await blocked.promise;
          late.resolve();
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
    const { items } = await json<{
      items: readonly {
        readonly id: string;
        readonly bpmnIdentity: { readonly processId: string };
      }[];
    }>(await admin("GET", "/models"));
    const model = items.find(
      ({ bpmnIdentity }) => bpmnIdentity.processId === "parallelReview",
    );
    assert.ok(model);
    const { id } = await json<{ id: string }>(
      await admin("POST", `/models/${model.id}/instances`, {
        data: { amount: "40" },
      }),
      201,
    );
    await entered.promise;
    const running = await state(admin, id, "running");
    await app.close();

    const reopened = await createServer(options);
    t.onTestFinished(() => reopened.close());
    const after = await signIn(
      await reopened.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    const unknown = await state(after, id, "unknown");
    assert.equal(unknown.id, running.id);
    assert.equal(calls, 1);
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
    assert.equal(calls, 2);
    assert.equal(completed.attempts.length, 2);
    assert.deepEqual(
      await json(await after("GET", `${attemptPath}/${old.id}`)),
      oldAttempt,
    );
  });
});
