import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Schedule,
  Scope,
} from "effect";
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

test("native PostgreSQL requires TLS from PGSSLMODE and respects explicit URL settings", async (t) => {
  const startupMessages: number[] = [];
  const sslRequest = 80_877_103;
  const protocolThree = 3 << 16;
  const listener = createServer((socket) => {
    let prefix = Buffer.alloc(0);
    function onData(data: Buffer) {
      prefix = Buffer.concat([prefix, data]);
      if (prefix.length < 8) return;
      socket.off("data", onData);
      const kind = prefix.readInt32BE(4);
      startupMessages.push(kind);
      if (kind === sslRequest) socket.end("N");
      else socket.end();
    }
    socket.on("data", onData);
  });
  listener.listen(0, "127.0.0.1");
  t.onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        listener.close(() => resolve());
      }),
  );
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = `postgresql://test@127.0.0.1:${address.port}/test`;
  const requireTls = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ PGSSLMODE: "require" }),
  );
  for (const connectionString of [url, `${url}?sslmode=disable`]) {
    const outcome = await Effect.runPromise(
      Effect.exit(Effect.scoped(openPostgres({ connectionString }))).pipe(
        Effect.provide(requireTls),
      ),
    );
    assert.equal(expectFailure(outcome, "StorageUnavailable"), "unavailable");
  }
  const duplicate = await Effect.runPromise(
    Effect.exit(
      Effect.scoped(
        openPostgres({
          connectionString: `${url}?sslmode=disable&sslmode=verify-full`,
        }),
      ),
    ),
  );
  assert.equal(expectFailure(duplicate, "StorageUnavailable"), "unavailable");
  const error = Exit.findErrorOption(duplicate);
  assert.ok(Option.isSome(error));
  assert.match(
    String(error.value.cause.cause),
    /Multiple PostgreSQL TLS settings/,
  );
  assert.deepEqual(startupMessages, [sslRequest, protocolThree]);
});

test.skipIf(postgresUrl === undefined)(
  "native PostgreSQL reports a connection already lost before COMMIT as unavailable",
  async (t) => {
    assert.ok(postgresUrl);
    const { client, name, connectionString } = await postgresSchema(
      t,
      postgresUrl,
    );
    const url = new URL(connectionString);
    const applicationName = `${name}_pre_commit`;
    url.searchParams.set("application_name", applicationName);
    const options = url.searchParams.get("options") ?? "";
    url.searchParams.set(
      "options",
      `${options} -c idle_in_transaction_session_timeout=1s`,
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openPostgres({
            connectionString: url.toString(),
          });
          const saved = yield* Deferred.make<void>();
          const proceed = yield* Deferred.make<void>();
          const transaction = yield* Effect.forkChild(
            Effect.exit(
              store.run((tx) =>
                Effect.gen(function* () {
                  yield* tx.put("before-commit", "order", true);
                  yield* Deferred.succeed(saved, undefined);
                  yield* Deferred.await(proceed);
                }),
              ),
            ),
          );
          yield* Effect.raceFirst(
            Deferred.await(saved),
            Fiber.join(transaction).pipe(
              Effect.flatMap(() =>
                Effect.die(
                  new Error("Transaction finished before it was ready"),
                ),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const pid = yield* Effect.promise(async () => {
              const { rows } = await client.query<{ pid: number }>(
                "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle in transaction'",
                [applicationName],
              );
              assert.equal(rows.length, 1);
              assert.ok(rows[0]);
              return rows[0].pid;
            });
            yield* Effect.promise(async () => {
              const active = await client.query(
                "SELECT 1 FROM pg_stat_activity WHERE pid = $1",
                [pid],
              );
              return active.rows.length !== 0;
            }).pipe(
              Effect.repeat({
                while: (connected) => connected,
                schedule: Schedule.spaced("25 millis"),
              }),
              Effect.timeout("4 seconds"),
            );
            // Allow the driver to observe the socket closing before the
            // transaction body resumes.
            yield* Effect.sleep("25 millis");
          }).pipe(Effect.ensuring(Deferred.succeed(proceed, undefined)));
          assert.equal(
            expectFailure(yield* Fiber.join(transaction), "StorageUnavailable"),
            "unavailable",
          );
          assert.equal(
            yield* store.run((tx) => tx.get("before-commit", "order")),
            undefined,
          );
        }),
      ),
    );
  },
);
