import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Effect, Exit, Option } from "effect";
import { test } from "vitest";
import { sqliteStorage } from "../../server-test/support/storage-fixture.ts";
import { openSqlite } from "../src/persistence/sqlite.ts";

test("official Effect SQLite adapter detects a busy commit and cleans up the failed transaction", async (t) => {
  const { path } = await sqliteStorage(t);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* openSqlite({ path });
        const reader = yield* Effect.acquireRelease(
          Effect.sync(() => new DatabaseSync(path, { readOnly: true })),
          (connection) => Effect.sync(() => connection.close()),
        );
        reader.exec("BEGIN");
        reader.prepare("SELECT * FROM getriebe_record").all();

        let written = false;
        const attempt = yield* Effect.exit(
          storage.run((tx) =>
            tx.put("workflow", "task", "done").pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  written = true;
                }),
              ),
            ),
          ),
        );
        // The body completed under the reader's shared lock, so it was
        // COMMIT, not BEGIN or the record write, that failed.
        assert.equal(written, true);
        const error = Exit.findErrorOption(attempt);
        assert.ok(Option.isSome(error));
        assert.equal(error.value._tag, "StorageConflict");

        reader.exec("ROLLBACK");
        assert.equal(
          yield* storage.run((tx) => tx.get("workflow", "task")),
          undefined,
        );
        yield* storage.run((tx) => tx.put("workflow", "task", "done"));
        assert.equal(
          yield* storage.run((tx) => tx.get("workflow", "task")),
          "done",
        );
      }),
    ),
  );
});
