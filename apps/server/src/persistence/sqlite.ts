import { SqliteClient } from "@effect/sql-sqlite-node";
import { PersistenceError } from "@getriebe/persistence";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlError } from "effect/sql/SqlError";
import { checkSchema, schemaFailure } from "./schema.ts";
import {
  makeTransactionService,
  type Query,
  type StorageFailure,
  StorageFault,
  storageFailure,
} from "./transactions.ts";

function sqliteError(error: SqlError, committing = false): StorageFailure {
  const cause = error.reason.cause;
  const code =
    typeof cause === "object" &&
    cause !== null &&
    "errcode" in cause &&
    typeof cause.errcode === "number"
      ? cause.errcode & 0xff
      : undefined;
  // SQLITE_BUSY and deferred constraint violations leave COMMIT unapplied.
  // The public driver cannot report whether other errors left it unapplied.
  if (committing && code !== 5 && code !== 19)
    return storageFailure(
      new PersistenceError(
        "commit-unknown",
        "SQLite commit could not be confirmed",
        { cause: error },
      ),
    );
  if (code === 5 || code === 6)
    return storageFailure(
      new PersistenceError("conflict", "The SQLite database is busy", {
        cause: error,
      }),
    );
  if (code === 14)
    return storageFailure(
      new PersistenceError(
        "unavailable",
        "Could not access the SQLite database",
        { cause: error },
      ),
    );
  return storageFailure(
    new PersistenceError("storage", "SQLite storage operation failed", {
      cause: error,
    }),
  );
}

const decodeChanges = Schema.decodeUnknownEffect(
  Schema.Struct({ changes: Schema.Union([Schema.Number, Schema.BigInt]) }),
);

export const openSqlite = Effect.fn("Storage.openSqlite")(function* ({
  path,
}: {
  readonly path: string;
}) {
  if (path.length === 0)
    return yield* new StorageFault({
      cause: new PersistenceError(
        "invalid-use",
        "SQLite path must be nonempty",
      ),
    });

  const services = yield* Layer.build(
    SqliteClient.layer({ filename: path, busyTimeout: 0, disableWAL: true }),
  ).pipe(
    Effect.mapError((cause) =>
      storageFailure(
        new PersistenceError(
          "unavailable",
          "Could not open the SQLite database",
          { cause },
        ),
      ),
    ),
  );
  const client = Context.get(services, SqliteClient.SqliteClient);

  const query: Query = (sql, parameters = []) => {
    // Common SQL uses named $1, $2, … placeholders. Bind values separately.
    const bindings =
      parameters.length === 0
        ? []
        : [
            Object.fromEntries(
              parameters.map((value, i) => [`$${i + 1}`, value]),
            ),
          ];
    const statement = client.unsafe<Readonly<Record<string, unknown>>>(
      sql,
      bindings,
    );
    return sql.startsWith("SELECT")
      ? statement.pipe(
          Effect.map((rows) => ({ rows, changes: 0 })),
          Effect.mapError((error) => sqliteError(error)),
        )
      : statement.raw.pipe(
          Effect.mapError((error) => sqliteError(error)),
          Effect.flatMap(decodeChanges),
          Effect.mapError((error) =>
            error instanceof Schema.SchemaError
              ? storageFailure(
                  new PersistenceError(
                    "storage",
                    "SQLite driver returned invalid row count",
                    { cause: error },
                  ),
                )
              : error,
          ),
          Effect.map(({ changes }) => ({ rows: [], changes: Number(changes) })),
        );
  };

  function transact<A, E, R>(work: (query: Query) => Effect.Effect<A, E, R>) {
    return Effect.suspend(() => {
      let committing = false;
      const body = Effect.suspend(() => work(query)).pipe(
        // Preserve the body cause separately from the driver's transaction errors.
        Effect.catchCause((cause) => Effect.fail({ cause })),
        Effect.tap(() =>
          Effect.sync(() => {
            committing = true;
          }),
        ),
      );
      return client
        .withTransaction(body)
        .pipe(
          Effect.catch(
            (error): Effect.Effect<never, E | StorageFailure> =>
              error instanceof SqlError
                ? Effect.fail(sqliteError(error, committing))
                : Effect.failCause(error.cause),
          ),
        );
    });
  }

  yield* query("PRAGMA synchronous = FULL").pipe(
    Effect.mapError(schemaFailure("SQLite")),
  );
  const supportsTimers = yield* transact(checkSchema).pipe(
    Effect.mapError(schemaFailure("SQLite")),
  );
  return yield* makeTransactionService(transact, supportsTimers);
});
