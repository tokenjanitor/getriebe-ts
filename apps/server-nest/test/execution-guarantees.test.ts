import assert from "node:assert/strict";
import {
  type JsonValue,
  type Persistence,
  PersistenceError,
  type StorageTransaction,
} from "@getriebe/persistence";
import { test, vi } from "vitest";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { defineServiceHandler } from "../src/index.ts";
import { listen, openStorage } from "./server-fixture.ts";

type Fault = "commit" | "rollback" | "conflict";

function isCompletedService(namespace: string, value: JsonValue): boolean {
  if (
    namespace !== "service-executions" ||
    !value ||
    typeof value !== "object" ||
    !("execution" in value) ||
    typeof value.execution !== "string"
  )
    return false;
  const record = JSON.parse(value.execution) as {
    attempts: readonly { state: string }[];
  };
  return record.attempts.at(-1)?.state === "completed";
}

function injectServiceResultFault(store: Persistence, fault: Fault) {
  const uncertain = new PersistenceError(
    "commit-unknown",
    "Lost fixture acknowledgement",
  );
  const conflict = new PersistenceError(
    "conflict",
    "Rejected fixture transaction",
  );
  let writes = 0;
  const persistence: Persistence = {
    capabilities: store.capabilities,
    close: () => store.close(),
    async transaction<T>(
      work: (tx: StorageTransaction) => Promise<T> | T,
    ): Promise<T> {
      let injected = false;
      const result = await store.transaction(async (tx) => {
        const result = await work({
          ...tx,
          async put(namespace, id, value) {
            await tx.put(namespace, id, value);
            if (isCompletedService(namespace, value)) {
              writes++;
              injected = writes === 1;
            }
          },
        });
        if (injected && fault === "rollback") throw uncertain;
        if (injected && fault === "conflict") throw conflict;
        return result;
      });
      if (injected && fault === "commit") throw uncertain;
      return result;
    },
  };
  return { persistence, writes: () => writes };
}

interface InstanceView {
  readonly data: Record<string, unknown>;
  readonly serviceTasks: readonly {
    readonly id: string;
    readonly state: string;
    readonly attempts: readonly { readonly id: string }[];
  }[];
}

durableStorageSuite("Worker result commit", (storage) => {
  test.for([
    { fault: "rollback", state: "unknown" },
    { fault: "commit", state: "completed" },
    { fault: "conflict", state: "conflict" },
  ] as const)(
    "reconciles $fault without repeating the external call",
    async ({ fault, state }, t) => {
      const store = await openStorage(await storage(t));
      t.onTestFinished(() => store.close());
      const injected = injectServiceResultFault(store, fault);
      let calls = 0;
      const handler = defineServiceHandler(
        { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
        async () => {
          // This read would block on SQLite if the dispatch transaction still held the writer.
          assert.equal(
            await store.transaction((tx) => tx.get("server", "initialized")),
            true,
          );
          calls++;
          return { eligible: { kind: "boolean", value: true } };
        },
      );
      const { origin } = await listen(t, {
        examples: true,
        persistence: injected.persistence,
        serviceHandlers: new Map([["check-amount", handler]]),
      });
      const requester = await signIn(origin, "requester");
      const { items } = await json<{
        items: { id: string; bpmnIdentity: { processId: string } }[];
      }>(await requester("GET", "/models"));
      const model = items.find(
        ({ bpmnIdentity }) => bpmnIdentity.processId === "parallelReview",
      );
      assert.ok(model);
      const instance = await json<{ id: string }>(
        await requester("POST", `/models/${model.id}/instances`, {
          data: { amount: "23" },
        }),
        201,
      );

      const { service, data } = await vi.waitFor(
        async () => {
          const current = await json<InstanceView>(
            await requester("GET", `/instances/${instance.id}`),
          );
          const service = current.serviceTasks[0];
          assert.ok(service);
          assert.equal(service.state, state);
          return { service, data: current.data };
        },
        { timeout: 3_000 },
      );

      assert.equal(service.attempts.length, 1);
      const attemptId = service.attempts[0]?.id;
      assert.ok(attemptId);
      const servicePath = `/service-tasks/${service.id}`;
      const { result } = await json<{ result?: unknown }>(
        await requester("GET", `${servicePath}/attempts/${attemptId}`),
      );
      assert.deepEqual(
        result,
        state === "completed" ? { eligible: true } : undefined,
      );
      assert.deepEqual(
        data,
        state === "completed"
          ? { amount: "23", eligible: true }
          : { amount: "23" },
      );
      await problem(
        await requester("POST", `${servicePath}/attempts`),
        403,
        "forbidden",
      );
      assert.equal(calls, 1);
      assert.equal(injected.writes(), 1);
    },
  );
});
