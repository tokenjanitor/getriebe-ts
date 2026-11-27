import assert from "node:assert/strict";
import {
  openSqlite,
  type Persistence,
  PersistenceError,
  type StorageTransaction,
} from "@getriebe/persistence";
import { test } from "vitest";
import { listen } from "./fixture.ts";

test("readiness returns an uncached 503 while storage is unavailable", async (t) => {
  const store = await openSqlite({ path: ":memory:" });
  t.onTestFinished(() => store.close());
  let healthy = true;
  const persistence: Persistence = {
    capabilities: store.capabilities,
    async transaction<A>(
      run: (tx: StorageTransaction) => Promise<A> | A,
    ): Promise<A> {
      if (!healthy) throw new PersistenceError("unavailable", "test storage");
      return store.transaction(run);
    },
    close: () => store.close(),
  };
  const { origin } = await listen(t, { persistence });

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
