import assert from "node:assert/strict";
import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect";
import { test } from "vitest";
import { postgresSchema } from "../../../packages/persistence/test-support/postgres-schema.ts";
import {
  postgresUrl,
  sqliteStorage,
} from "../../server-test/support/storage-fixture.ts";
import { openPostgres } from "../src/persistence/postgres.ts";
import { openSqlite } from "../src/persistence/sqlite.ts";
import type { StorageFailure } from "../src/persistence/transactions.ts";

function expectFailure<A>(
  outcome: Exit.Exit<A, StorageFailure>,
  tag: StorageFailure["_tag"],
) {
  const error = Exit.findErrorOption(outcome);
  assert.ok(Option.isSome(error));
  assert.equal(error.value._tag, tag);
  return error.value.cause.code;
}

test("native SQLite storage rejects escaped and nested access and drains before closing", async (t) => {
  const { path } = await sqliteStorage(t);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const storageScope = yield* Scope.fork(yield* Effect.scope);
        const store = yield* Scope.provide(openSqlite({ path }), storageScope);

        const escaped = yield* store.run(Effect.succeed);
        assert.equal(
          expectFailure(
            yield* Effect.exit(escaped.get("workflow", "order")),
            "StorageFault",
          ),
          "invalid-use",
        );

        const nested = yield* Effect.exit(
          store.run(() => store.run(() => Effect.void)),
        );
        assert.equal(expectFailure(nested, "StorageFault"), "invalid-use");

        const admitted = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const write = yield* Effect.forkChild(
          store.run((tx) =>
            Effect.gen(function* () {
              yield* tx.put("workflow", "order", "done");
              yield* Deferred.succeed(admitted, undefined);
              yield* Deferred.await(finish);
            }),
          ),
        );
        yield* Deferred.await(admitted);
        const close = yield* Effect.forkChild(
          Scope.close(storageScope, Exit.void),
          {
            startImmediately: true,
          },
        );
        yield* Effect.sync(() =>
          assert.equal(close.pollUnsafe(), undefined),
        ).pipe(Effect.ensuring(Deferred.succeed(finish, undefined)));
        yield* Fiber.join(write);
        yield* Fiber.join(close);
        assert.equal(
          expectFailure(
            yield* Effect.exit(store.run((tx) => tx.get("workflow", "order"))),
            "StorageFault",
          ),
          "invalid-use",
        );

        const reopened = yield* openSqlite({ path });
        assert.equal(
          yield* reopened.run((tx) => tx.get("workflow", "order")),
          "done",
        );
      }),
    ),
  );
});

test.skipIf(postgresUrl === undefined)(
  "native PostgreSQL distinguishes a known commit conflict from a lost commit acknowledgement",
  async (t) => {
    assert.ok(postgresUrl);
    const { client, name, connectionString } = await postgresSchema(
      t,
      postgresUrl,
    );
    await Effect.runPromise(Effect.scoped(openPostgres({ connectionString })));
    await client.query(`
      CREATE FUNCTION ${name}.fail_commit() RETURNS trigger AS $$
      BEGIN
        IF NEW.namespace = 'serialization-conflict' THEN
          RAISE EXCEPTION 'test serialization abort' USING ERRCODE = '40001';
        END IF;
        PERFORM pg_terminate_backend(pg_backend_pid());
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE CONSTRAINT TRIGGER fail_commit
        AFTER INSERT ON ${name}.getriebe_record
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.namespace IN ('serialization-conflict', 'disconnect'))
        EXECUTE FUNCTION ${name}.fail_commit();
    `);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openPostgres({ connectionString });
          const conflict = yield* Effect.exit(
            store.run((tx) => tx.put("serialization-conflict", "order", true)),
          );
          assert.equal(expectFailure(conflict, "StorageConflict"), "conflict");
          assert.equal(
            yield* store.run((tx) => tx.get("serialization-conflict", "order")),
            undefined,
          );

          const lost = yield* Effect.exit(
            store.run((tx) => tx.put("disconnect", "order", true)),
          );
          assert.equal(expectFailure(lost, "CommitUnknown"), "commit-unknown");

          yield* store.run((tx) => tx.put("workflow", "another-order", true));
          assert.equal(
            yield* store.run((tx) => tx.get("workflow", "another-order")),
            true,
          );
        }),
      ),
    );
  },
);
