import assert from "node:assert/strict";
import { PersistenceError } from "@getriebe/persistence";
import { Effect } from "effect";
import { test } from "vitest";
import {
  StorageUnavailable,
  type TransactionService,
} from "../src/persistence/transactions.ts";
import { listen, openStorage } from "./fixture.ts";

test("readiness returns an uncached 503 while storage is unavailable", async (t) => {
  const store = await openStorage({ kind: "sqlite", path: ":memory:" });
  t.onTestFinished(() => store.close());
  let healthy = true;
  const transactions: TransactionService = {
    run: (work) =>
      Effect.suspend(() =>
        healthy
          ? store.transactions.run(work)
          : Effect.fail(
              new StorageUnavailable({
                cause: new PersistenceError("unavailable", "test storage"),
              }),
            ),
      ),
  };
  const { origin } = await listen(t, { transactions });

  for (const [available, status] of [
    [true, 200],
    [false, 503],
    [true, 200],
  ] as const) {
    healthy = available;
    const response = await fetch(`${origin}/api/v1/health/ready`);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ready: available });
  }
});
