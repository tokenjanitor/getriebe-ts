# Persistence

`@getriebe/persistence` exposes the same transaction contract for an SQLite
file, an in-memory SQLite database, and PostgreSQL. Select the adapter once
when composing the application. Pass its transaction handle to every
component participating in an atomic change.

```ts
import { openSqlite } from "@getriebe/persistence";

const persistence = await openSqlite(); // ./getriebe.sqlite
try {
  await persistence.transaction(async (tx) => {
    await tx.put("workflow", "order-1", { phase: "waiting" });
    await tx.put("worklist", "review-order-1", { phase: "offered" });
  });
} finally {
  await persistence.close();
}
```

A transaction callback can get, list, put and delete JSON records. An absent
record returns `undefined`. A stored JSON `null` remains a valid value.
Namespaces and IDs must be nonempty Unicode strings without NUL and fit in
512 UTF-8 bytes each. The MVP list reads the entire namespace in ascending ID
order using JavaScript string order. Codecs and business invariants belong to
the component that owns a namespace.

Await every storage operation inside the callback. A failed storage operation
aborts the transaction even if application code catches it. A handle expires
when its callback settles. External effects, including notifications and calls
to service handlers, belong outside the storage transaction. `close()` drains
accepted transactions and releases the connection or pool.

Adapter failures use stable `PersistenceError.code` values.

| Code                  | Meaning to callers                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `conflict`            | A concurrent transaction prevented completion. Retry the whole operation only when the caller's contract permits it.        |
| `unavailable`         | The database cannot be opened or a connection is unavailable.                                                               |
| `storage`             | A database operation failed.                                                                                                |
| `commit-unknown`      | The outcome of a COMMIT could not be confirmed. Reconcile by reading state before deciding whether to repeat the operation. |
| `schema-incompatible` | The database schema cannot be used by this version.                                                                         |
| `invalid-use`         | The adapter or transaction handle was used outside its contract.                                                            |

## Adapter assumptions

- The SQLite adapter uses Node's synchronous SQLite API, one connection per
  adapter, `BEGIN IMMEDIATE`, and `synchronous = FULL`. It queues transactions
  on the connection and reports contention from other connections promptly.
  Use `openSqlite({ path: ":memory:" })` for a disposable store.
- `openPostgres({ connectionString })` uses a node-postgres pool and one
  serializable transaction per callback. It reports serialization/deadlock
  errors as conflicts. Use a database configured for normal durable commits,
  including the standard `fsync` and `synchronous_commit` settings.
- A successful ordered shutdown and reopen preserves committed changes in an
  SQLite file or a PostgreSQL database. The in-memory adapter advertises its
  non-durable nature. Contracts rely on the database and its deployment
  settings. The tests cover this application's adapter behavior; abrupt crash
  recovery and external effects require additional checks.
- Opening an empty database creates schema version 1. Opening an unsupported
  schema version fails before any records can be accessed. Run the adapter
  against a database or schema dedicated to this application.

## Verify locally

From the repository root, `pnpm check` runs the SQLite and in-memory tests.
Supply a PostgreSQL test URL to run the same contract against PostgreSQL.
This example covers the persistence contract; the full server PostgreSQL suite
also needs the two separate disposable databases described in the
[root guide](../../README.md#postgresql-test-coverage).
The tests create and remove their own schemas and require permission to
create schemas and terminate their own sessions.

```sh
docker compose up -d --wait postgres
GETRIEBE_TEST_POSTGRES_URL=postgresql://postgres:postgres@127.0.0.1:55432/getriebe pnpm test:postgres
docker compose stop postgres
```

Compose binds the development database to loopback. Its credentials are
intended for development, and its named volume retains the database between
runs.
