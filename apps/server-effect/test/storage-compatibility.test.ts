import assert from "node:assert/strict";
import {
  openPostgres as openSharedPostgres,
  openSqlite as openSharedSqlite,
} from "@getriebe/persistence";
import { Effect } from "effect";
import { test } from "vitest";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { openStorage } from "./fixture.ts";

durableStorageSuite("Storage format between the server variants", (storage) => {
  test("the Effect adapter reopens and writes the shared database format", async (t) => {
    const options = await storage(t);
    const openShared = () =>
      options.kind === "postgres"
        ? openSharedPostgres({ connectionString: options.connectionString })
        : openSharedSqlite({ path: options.path });
    const original = await openShared();
    t.onTestFinished(() => original.close());
    const value = {
      label: "Prüfung",
      nested: [true, "9007199254740993", null],
    };
    await original.transaction((tx) =>
      tx.put("compatibility", "original", value),
    );
    await original.close();

    const effect = await openStorage(options);
    t.onTestFinished(() => effect.close());
    await Effect.runPromise(
      effect.transactions.run((tx) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* tx.get("compatibility", "original"), value);
          assert.equal(yield* tx.delete("compatibility", "original"), true);
          yield* tx.put("compatibility", "effect", value);
        }),
      ),
    );
    await effect.close();

    const reopened = await openShared();
    t.onTestFinished(() => reopened.close());
    assert.deepEqual(
      await reopened.transaction((tx) => tx.list("compatibility")),
      [{ id: "effect", value }],
    );
  });
});
