import assert from "node:assert/strict";
import { type TestContext, test } from "vitest";
import {
  openPostgres,
  type Persistence,
} from "../../../packages/persistence/dist/index.js";
import { json, problem } from "./http-client.ts";
import { startPoolOrder } from "./pool-order.ts";
import {
  isLoopbackPostgres,
  postgresCommitRelay,
} from "./postgres-commit-relay.ts";
import { postgresStorage, postgresUrl } from "./storage-fixture.ts";

async function snapshot(order: Awaited<ReturnType<typeof startPoolOrder>>) {
  return {
    task: await json(await order.admin("GET", order.taskPath)),
    attempt: await json(await order.admin("GET", order.attemptPath)),
    process: await json(await order.admin("GET", order.instancePath)),
    history: await order.history(),
  };
}

export function commitOutcomeSuite(
  variant: string,
  listen: (
    context: TestContext,
    options: { readonly persistence: Persistence },
  ) => Promise<{ readonly origin: string }>,
): void {
  const enabled = postgresUrl !== undefined && isLoopbackPostgres(postgresUrl);
  for (const outcome of ["rolled-back", "committed"] as const) {
    test.skipIf(!enabled)(
      `${variant} reports a lost PostgreSQL commit response once (${outcome})`,
      async (t) => {
        const storage = await postgresStorage(t);
        const relay = await postgresCommitRelay(t, storage.connectionString);
        const store = await openPostgres(relay);
        t.onTestFinished(() => store.close());

        let trackedTaskId: string | undefined;
        let attempts = 0;
        const persistence: Persistence = {
          ...store,
          transaction(work) {
            return store.transaction((tx) => {
              let counted = false;
              return work({
                ...tx,
                get(namespace, id) {
                  if (
                    !counted &&
                    namespace === "user-tasks" &&
                    id === trackedTaskId
                  ) {
                    counted = true;
                    attempts++;
                  }
                  return tx.get(namespace, id);
                },
              });
            });
          },
        };
        const { origin } = await listen(t, { persistence });
        const order = await startPoolOrder(origin);
        await json(await order.claim());
        const before = await snapshot(order);

        trackedTaskId = order.task.id;
        relay.interrupt(outcome);
        await problem(await order.complete(), 503, "commit-unknown");
        trackedTaskId = undefined;
        assert.equal(attempts, 1);
        assert.equal(relay.outcome(), outcome);

        if (outcome === "rolled-back") {
          assert.deepEqual(await snapshot(order), before);
          return;
        }

        const process = await json<{ status: string; data: unknown }>(
          await order.admin("GET", order.instancePath),
        );
        assert.equal(process.status, "completed");
        assert.deepEqual(process.data, { amount: "23", approved: true });
        for (const path of [order.taskPath, order.attemptPath]) {
          const { state, result } = await json<{
            state: string;
            result: unknown;
          }>(await order.admin("GET", path));
          assert.equal(state, "completed");
          assert.deepEqual(result, { approved: true });
        }
        assert.deepEqual(
          (await order.history()).map(({ event }) => event),
          ["created", "claimed", "completed"],
        );
      },
    );
  }
}
