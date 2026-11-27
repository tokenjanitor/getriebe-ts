import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openPostgres,
  openSqlite,
  type Persistence,
  PersistenceError,
  type PersistenceErrorCode,
  type StorageTransaction,
} from "@getriebe/persistence";
import pg from "pg";
import { describe, type TestContext, test } from "vitest";

interface Fixture {
  open(): Promise<Persistence>;
  setSchemaVersion(version: number): Promise<void>;
}

type CreateFixture = (context: TestContext) => Promise<Fixture>;

interface PostgresFixture extends Fixture {
  disconnectDuringCommit(): Promise<void>;
}

async function sqlite(context: TestContext): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "getriebe-sqlite-"));
  const path = join(directory, "contract.sqlite");
  context.onTestFinished(() => rm(directory, { force: true, recursive: true }));
  return {
    open: () => openSqlite({ path }),
    async setSchemaVersion(version) {
      using database = new DatabaseSync(path);
      database.prepare("UPDATE getriebe_schema SET version = ?").run(version);
    },
  };
}

async function postgres(
  context: TestContext,
  connectionString: string,
): Promise<PostgresFixture> {
  const schema = `getriebe_test_${randomUUID().replaceAll("-", "")}`;
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await client.end();
    throw error;
  }
  context.onTestFinished(async () => {
    try {
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await client.end();
    }
  });
  const scoped = new URL(connectionString);
  const options = scoped.searchParams.get("options") ?? "";
  scoped.searchParams.set(
    "options",
    `${options} -c search_path=${schema}`.trim(),
  );
  return {
    open: () => openPostgres({ connectionString: scoped.href }),
    async setSchemaVersion(version) {
      await client.query(`UPDATE ${schema}.getriebe_schema SET version = $1`, [
        version,
      ]);
    },
    async disconnectDuringCommit() {
      await client.query(`
        CREATE FUNCTION ${schema}.disconnect_on_commit() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_terminate_backend(pg_backend_pid());
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE CONSTRAINT TRIGGER disconnect_on_commit
          AFTER INSERT ON ${schema}.getriebe_record
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW WHEN (NEW.namespace = 'disconnect')
          EXECUTE FUNCTION ${schema}.disconnect_on_commit();
      `);
    },
  };
}

function isCode(code: PersistenceErrorCode) {
  return (error: unknown): boolean =>
    error instanceof PersistenceError && error.code === code;
}

function storageContract(
  name: string,
  create: CreateFixture,
  skip = false,
): void {
  describe.skipIf(skip)(name, () => {
    test("commits multiple namespaces and reopens a durable database", async (context) => {
      const fixture = await create(context);
      const payload = {
        quantity: "9223372036854775807",
        cost: "19.99",
        choices: [true, null],
      };
      const first = await fixture.open();
      try {
        assert.equal(first.capabilities.survivesOrderedRestart, true);
        await first.transaction(async (transaction) => {
          await transaction.put("workflow", "2", payload);
          await transaction.put("workflow", "1", null);
          await transaction.put("worklist", "1", { phase: "offered" });
        });
      } finally {
        await first.close();
      }

      const restarted = await fixture.open();
      try {
        await restarted.transaction(async (tx) => {
          assert.deepEqual(await tx.list("workflow"), [
            { id: "1", value: null },
            { id: "2", value: payload },
          ]);
          assert.deepEqual(await tx.get("worklist", "1"), { phase: "offered" });
          assert.equal(await tx.delete("workflow", "1"), true);
          assert.equal(await tx.delete("workflow", "1"), false);
          assert.equal(await tx.get("workflow", "1"), undefined);
        });
      } finally {
        await restarted.close();
      }
    });

    test("rolls back consumer errors atomically and rejects an escaped transaction", async (context) => {
      const fixture = await create(context);
      const store = await fixture.open();
      try {
        const reason = new Error("stop without committing");
        await assert.rejects(
          store.transaction(async (tx) => {
            await tx.put("workflow", "instance", { state: "complete" });
            await tx.put("worklist", "task", { state: "done" });
            throw reason;
          }),
          (error: unknown) => error === reason,
        );

        const escaped = await store.transaction(async (tx) => {
          assert.equal(await tx.get("workflow", "instance"), undefined);
          assert.equal(await tx.get("worklist", "task"), undefined);
          return tx;
        });
        await assert.rejects(
          escaped.put("worklist", "task", {}),
          isCode("invalid-use"),
        );
        await assert.rejects(
          store.transaction(async () => {
            await store.transaction(() => 1);
          }),
          isCode("invalid-use"),
        );
      } finally {
        await store.close();
      }
    });

    test("rejects write conflicts without leaving a partial update", async (context) => {
      const fixture = await create(context);
      const first = await fixture.open();
      const second = await fixture.open();
      try {
        await first.transaction((tx) =>
          tx.put("workflow", "order", { count: 0 }),
        );
        const started = Promise.withResolvers<void>();
        const proceed = Promise.withResolvers<void>();
        const useA = async (tx: StorageTransaction) => {
          assert.deepEqual(await tx.get("workflow", "order"), { count: 0 });
          await tx.put("audit", "A", true);
          started.resolve();
          await proceed.promise;
          await tx.put("workflow", "order", { count: 1 });
        };
        const transactionA = first.transaction(useA);
        void transactionA.catch((cause: unknown) => started.reject(cause));
        const useB = () =>
          second.transaction((tx) => tx.put("workflow", "order", { count: 2 }));
        const sqliteAdapter = first.capabilities.adapter === "sqlite";
        try {
          await started.promise;
          if (sqliteAdapter) {
            await assert.rejects(useB(), isCode("conflict"));
          } else {
            await useB();
          }
        } finally {
          proceed.resolve();
          if (sqliteAdapter) {
            await transactionA;
          } else {
            await assert.rejects(transactionA, isCode("conflict"));
          }
        }
        await first.transaction(async (tx) => {
          assert.deepEqual(await tx.get("workflow", "order"), {
            count: sqliteAdapter ? 1 : 2,
          });
          assert.equal(
            await tx.get("audit", "A"),
            sqliteAdapter ? true : undefined,
          );
        });
      } finally {
        await first.close();
        await second.close();
      }
    });

    test("rejects an unsupported schema version at open", async (context) => {
      const fixture = await create(context);
      const store = await fixture.open();
      await store.close();
      await fixture.setSchemaVersion(2);
      await assert.rejects(fixture.open(), isCode("schema-incompatible"));
    });
  });
}

storageContract("SQLite storage contract", sqlite);
const postgresUrl = process.env.GETRIEBE_TEST_POSTGRES_URL;
storageContract(
  "PostgreSQL storage contract",
  (context) => {
    if (postgresUrl === undefined) {
      throw new Error("GETRIEBE_TEST_POSTGRES_URL is required");
    }
    return postgres(context, postgresUrl);
  },
  postgresUrl === undefined,
);

test("invalid SQLite file path is an unavailable store", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "getriebe-sqlite-"));
  context.onTestFinished(() => rm(directory, { force: true, recursive: true }));
  await assert.rejects(
    openSqlite({ path: join(directory, "missing", "contract.sqlite") }),
    isCode("unavailable"),
  );
});

test("SQLite in-memory storage is explicitly non-durable, drains accepted work, and rejects post-close calls", async () => {
  const store = await openSqlite({ path: ":memory:" });
  try {
    assert.equal(store.capabilities.survivesOrderedRestart, false);
    const put = store.transaction((tx) =>
      tx.put("workflow", "order", "pending"),
    );
    const get = store.transaction((tx) => tx.get("workflow", "order"));
    const close = store.close();
    await put;
    assert.equal(await get, "pending");
    await close;
    await assert.rejects(
      store.transaction(() => 42),
      isCode("invalid-use"),
    );
  } finally {
    await store.close();
  }
});

test.skipIf(postgresUrl === undefined)(
  "invalid PostgreSQL database is an unavailable store",
  async () => {
    if (postgresUrl === undefined) {
      return;
    }
    const invalidDatabase = new URL(postgresUrl);
    invalidDatabase.pathname = `/missing_${randomUUID().replaceAll("-", "")}`;
    await assert.rejects(
      openPostgres({ connectionString: invalidDatabase.href }),
      isCode("unavailable"),
    );
  },
);

test.skipIf(postgresUrl === undefined)(
  "an interrupted PostgreSQL commit reports an unknown outcome",
  async (context) => {
    if (postgresUrl === undefined) {
      return;
    }
    const fixture = await postgres(context, postgresUrl);
    const store = await fixture.open();
    try {
      await fixture.disconnectDuringCommit();
      await assert.rejects(
        store.transaction((tx) => tx.put("disconnect", "order", true)),
        isCode("commit-unknown"),
      );
      await store.transaction((tx) =>
        tx.put("workflow", "separate-order", true),
      );
    } finally {
      await store.close();
    }
  },
);
