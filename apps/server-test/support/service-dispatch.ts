import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type { ProcessData, ValueKind } from "@getriebe/process-values";
import { test, vi } from "vitest";
import { json, signIn } from "./http-client.ts";
import { serviceTaskModel } from "./service-task-model.ts";
import { durableStorageSuite, type TestStorage } from "./storage-fixture.ts";

interface TestServiceHandler {
  readonly inputs: Readonly<Record<string, ValueKind>>;
  readonly outputs: Readonly<Record<string, ValueKind>>;
  invoke(
    inputs: ProcessData,
    context: { readonly attemptId: string },
  ): Promise<ProcessData>;
}

interface DispatchOptions {
  readonly storage: TestStorage;
  readonly serviceHandlers: ReadonlyMap<string, TestServiceHandler>;
}

interface ListeningServer {
  readonly origin: string;
  close(): Promise<void>;
}

const ports = {
  inputs: { amount: "decimal" },
  outputs: { receipt: "string" },
} as const;

interface Attempt {
  readonly id: string;
  readonly state: string;
  readonly result?: object;
}

interface Instance {
  readonly status: string;
  readonly data: object;
  readonly serviceTasks: readonly {
    readonly id: string;
    readonly state: string;
    readonly attempts: readonly Attempt[];
  }[];
}

export function serviceDispatchSuite(
  variant: string,
  startServer: (options: DispatchOptions) => Promise<ListeningServer>,
): void {
  durableStorageSuite(
    `${variant} service dispatch after an explicit retry`,
    (storage) => {
      test("a late result cannot advance the workflow while its replacement is running", async (t) => {
        const releaseFirst = Promise.withResolvers<void>();
        const returnFirst = Promise.withResolvers<void>();
        const releaseRetry = Promise.withResolvers<void>();
        const retryStarted = Promise.withResolvers<string>();
        const calls: string[] = [];
        const handler: TestServiceHandler = {
          ...ports,
          async invoke(_, { attemptId }) {
            calls.push(attemptId);
            if (calls.length === 1) {
              await releaseFirst.promise;
              returnFirst.resolve();
              return { receipt: { kind: "string", value: "first-result" } };
            }
            retryStarted.resolve(attemptId);
            await releaseRetry.promise;
            return { receipt: { kind: "string", value: "retry-result" } };
          },
        };
        const options = {
          storage: await storage(t),
          serviceHandlers: new Map([["receipt", handler]]),
        };
        const first = await startServer(options);
        t.onTestFinished(async () => {
          releaseFirst.resolve();
          releaseRetry.resolve();
          await first.close();
        });
        const firstAdmin = await signIn(first.origin, "admin");
        const { modelId } = await json<{ modelId: string }>(
          await firstAdmin("POST", "/deployments", serviceTaskModel()),
          201,
        );
        const { id } = await json<{ id: string }>(
          await firstAdmin("POST", `/models/${modelId}/instances`, {
            data: { amount: "1" },
          }),
          201,
        );
        const instancePath = `/instances/${id}`;
        const execution = await vi.waitFor(async () => {
          const instance = await json<Instance>(
            await firstAdmin("GET", instancePath),
          );
          assert.equal(instance.serviceTasks[0]?.state, "running");
          assert.equal(calls.length, 1);
          return instance.serviceTasks[0];
        });
        const [originalId] = calls;
        assert.ok(originalId);
        await first.close();

        const restarted = await startServer(options);
        t.onTestFinished(async () => {
          releaseRetry.resolve();
          await restarted.close();
        });
        const admin = await signIn(restarted.origin, "admin");
        const attemptsPath = `/service-tasks/${execution.id}/attempts`;
        const originalPath = `${attemptsPath}/${originalId}`;
        const original = await json<Attempt>(await admin("GET", originalPath));
        assert.equal(original.state, "unknown");
        assert.equal(original.result, undefined);
        assert.deepEqual(calls, [originalId]);

        const retry = await json<Attempt>(
          await admin("POST", attemptsPath),
          201,
        );
        assert.notEqual(retry.id, originalId);
        assert.equal(await retryStarted.promise, retry.id);
        releaseFirst.resolve();
        await returnFirst.promise;
        // Let the fulfilled handler promise reach the old runner while B is held.
        await setImmediate();
        const waiting = await json<Instance>(await admin("GET", instancePath));
        assert.equal(waiting.status, "active");
        assert.deepEqual(waiting.data, { amount: "1" });
        assert.deepEqual(
          waiting.serviceTasks[0]?.attempts.map(({ id, state }) => ({
            id,
            state,
          })),
          [
            { id: originalId, state: "unknown" },
            { id: retry.id, state: "running" },
          ],
        );

        releaseRetry.resolve();
        await vi.waitFor(async () => {
          const instance = await json<Instance>(
            await admin("GET", instancePath),
          );
          assert.equal(instance.status, "completed");
          assert.deepEqual(instance.data, {
            amount: "1",
            receipt: "retry-result",
          });
        });
        assert.deepEqual(
          await json<Attempt>(await admin("GET", originalPath)),
          original,
        );
        const accepted = await json<Attempt>(
          await admin("GET", `${attemptsPath}/${retry.id}`),
        );
        assert.equal(accepted.state, "completed");
        assert.deepEqual(accepted.result, { receipt: "retry-result" });
        assert.deepEqual(calls, [originalId, retry.id]);
      });
    },
  );
}
