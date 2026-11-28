import type { ConnectionOptions } from "node:tls";
import { NodeFileSystem } from "@effect/platform-node";
import { type PgConnection, PgPool } from "@effect/sql-pg";
import { PersistenceError } from "@getriebe/persistence";
import { Config, Effect, Exit, FileSystem, Option, Redacted } from "effect";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import { checkSchema, schemaFailure } from "./schema.ts";
import {
  makeTransactionService,
  type Query,
  type StorageFailure,
  StorageFault,
  storageFailure,
} from "./transactions.ts";

const serializable = "BEGIN ISOLATION LEVEL SERIALIZABLE";
const environmentPassword = Config.option(Config.Redacted("PGPASSWORD"));
const environmentSslMode = Config.option(Config.String("PGSSLMODE"));

function sqlState(error: SqlError): string | undefined {
  const cause = error.reason.cause;
  return cause instanceof Error &&
    "code" in cause &&
    typeof cause.code === "string"
    ? cause.code
    : undefined;
}

function postgresError(cause: SqlError): StorageFailure {
  const code = sqlState(cause);
  if (code === "40001" || code === "40P01" || code === "55P03")
    return storageFailure(
      new PersistenceError(
        "conflict",
        "The PostgreSQL transaction conflicted with another transaction",
        { cause },
      ),
    );
  if (cause.reason._tag === "ConnectionError" || code === "57P01")
    return unavailableConnection(cause);
  return storageFailure(
    new PersistenceError("storage", "PostgreSQL storage operation failed", {
      cause,
    }),
  );
}

function unavailableConnection(cause: SqlError): StorageFailure {
  return storageFailure(
    new PersistenceError("unavailable", "PostgreSQL connection unavailable", {
      cause,
    }),
  );
}

function observedConnectionFailure(connection: PgConnection.PgConnection) {
  // In the pinned driver the pool and the reserved connection share this
  // snapshot. Query errors alone cannot tell whether COMMIT was sent.
  const key = "~@effect/sql-pg/PgConnection/internals";
  if (!(key in connection)) return undefined;
  const internals = connection[key];
  if (
    typeof internals !== "object" ||
    internals === null ||
    !("deadError" in internals) ||
    typeof internals.deadError !== "function"
  )
    return undefined;
  const error: unknown = internals.deadError();
  return isSqlError(error) ? error : undefined;
}

function commit(connection: PgConnection.PgConnection) {
  return Effect.suspend(() => {
    const alreadyDead = observedConnectionFailure(connection);
    if (alreadyDead !== undefined) {
      return Effect.fail(unavailableConnection(alreadyDead));
    }
    return connection.query("COMMIT", [], false).pipe(
      Effect.mapError((cause) => {
        const code = sqlState(cause);
        // Only a definitive PostgreSQL error proves that no commit occurred.
        if (
          code?.startsWith("23") ||
          (code?.startsWith("40") && code !== "40003")
        )
          return postgresError(cause);
        return storageFailure(
          new PersistenceError(
            "commit-unknown",
            "PostgreSQL commit could not be confirmed",
            { cause },
          ),
        );
      }),
      Effect.flatMap((result) =>
        result.command === "COMMIT"
          ? Effect.void
          : Effect.fail(
              new StorageFault({
                cause: new PersistenceError(
                  "storage",
                  "PostgreSQL rejected the transaction at commit",
                ),
              }),
            ),
      ),
    );
  });
}

function connectionFailure(cause: unknown): StorageFailure {
  return storageFailure(
    new PersistenceError("unavailable", "Could not connect to PostgreSQL", {
      cause,
    }),
  );
}

function transact<A, E, R>(
  pool: PgPool.PgPool,
  begin: string,
  work: (query: Query) => Effect.Effect<A, E, R>,
) {
  return Effect.scoped(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const connection = yield* pool.reserve.pipe(
          Effect.mapError(connectionFailure),
        );
        const query: Query = (sql, parameters) =>
          connection.query(sql, parameters, false).pipe(
            Effect.map(({ rows, rowCount }) => ({ rows, changes: rowCount })),
            Effect.mapError(postgresError),
          );
        yield* query(begin);
        const result = yield* Effect.exit(
          Effect.suspend(() => work(query)).pipe(
            Effect.tap(() => commit(connection)),
          ),
        );
        if (Exit.isSuccess(result)) return result.value;
        const rollback = yield* Effect.exit(
          connection.query("ROLLBACK", [], false),
        );
        if (Exit.isFailure(rollback)) yield* pool.invalidate(connection);
        return yield* Effect.failCause(result.cause);
      }),
    ),
  );
}

function invalidSettings(cause: unknown): StorageFailure {
  return storageFailure(
    new PersistenceError(
      "unavailable",
      "Invalid PostgreSQL connection settings",
      { cause },
    ),
  );
}

const poolOptions = Effect.fn("Storage.postgresOptions")(function* (
  connectionString: string,
) {
  const url = yield* Effect.try({
    try: () => new URL(connectionString),
    catch: invalidSettings,
  });
  const params = url.searchParams;
  const files = ["sslrootcert", "sslcert", "sslkey"] as const;
  for (const key of [
    ...files,
    "sslmode",
    "ssl",
    "sslnegotiation",
    "uselibpqcompat",
  ]) {
    if (params.getAll(key).length > 1)
      return yield* invalidSettings(
        new Error(`Multiple PostgreSQL TLS settings for ${key}`),
      );
  }
  if (params.get("sslnegotiation") === "direct")
    return yield* invalidSettings(
      new Error("Direct TLS negotiation is not supported"),
    );

  const mode = params.get("sslmode");
  const flag = params.get("ssl");
  const libpq = params.get("uselibpqcompat") === "true";
  let ssl: PgPool.Config["ssl"];
  if (
    mode === null &&
    flag === null &&
    files.every((key) => !params.has(key))
  ) {
    const environmentMode = yield* environmentSslMode.pipe(
      Effect.mapError(invalidSettings),
    );
    // Match node-postgres when the connection string has no TLS settings.
    switch (Option.getOrUndefined(environmentMode)) {
      case "disable":
        ssl = false;
        break;
      case "prefer":
      case "require":
      case "verify-ca":
      case "verify-full":
        ssl = true;
        break;
      case "no-verify":
        ssl = { rejectUnauthorized: false };
        break;
    }
  } else if (mode === "disable" || (mode === null && flag === "0")) {
    ssl = false;
  } else if (
    mode === "no-verify" ||
    mode === "prefer" ||
    mode === "allow" ||
    (libpq && (mode === "require" || mode === "verify-ca")) ||
    flag === "true" ||
    flag === "1" ||
    flag === "no-verify" ||
    files.some((key) => params.has(key))
  ) {
    const filesystem = yield* FileSystem.FileSystem;
    const read = (key: (typeof files)[number]) => {
      const path = params.get(key);
      return path
        ? filesystem.readFileString(path).pipe(Effect.mapError(invalidSettings))
        : Effect.succeed(undefined);
    };
    const ca = yield* read("sslrootcert");
    const cert = yield* read("sslcert");
    const key = yield* read("sslkey");
    const withoutVerification =
      mode === "no-verify" ||
      (mode === null && flag === "no-verify") ||
      (libpq &&
        (mode === "prefer" || (mode === "require" && ca === undefined)));
    if (libpq && mode === "verify-ca" && ca === undefined)
      return yield* invalidSettings(
        new Error("sslmode=verify-ca requires sslrootcert"),
      );
    const tls: ConnectionOptions = {
      ca,
      cert,
      key,
      rejectUnauthorized: !withoutVerification,
      ...(libpq &&
      (mode === "verify-ca" || (mode === "require" && ca !== undefined))
        ? { checkServerIdentity: () => undefined }
        : {}),
    };
    ssl = tls;
    // The native URL parser doesn't recognise the legacy opt-in mode.
    if (mode === "no-verify") params.set("sslmode", "require");
  }

  const password =
    url.password === "" && !params.has("password")
      ? Option.getOrUndefined(
          yield* environmentPassword.pipe(Effect.mapError(invalidSettings)),
        )
      : undefined;
  return {
    url: Redacted.make(url.toString()),
    password,
    ssl,
    connectTimeout: "5 seconds",
    acquireTimeout: "5 seconds",
    idleTimeout: "10 seconds",
  } satisfies PgPool.Config;
});

export const openPostgres = Effect.fn("Storage.openPostgres")(function* ({
  connectionString,
}: {
  readonly connectionString: string;
}) {
  if (connectionString.trim() === "")
    return yield* new StorageFault({
      cause: new PersistenceError(
        "invalid-use",
        "A PostgreSQL connection string is required",
      ),
    });

  const options = yield* poolOptions(connectionString).pipe(
    Effect.provide(NodeFileSystem.layer),
  );
  const pool = yield* PgPool.make(options).pipe(
    Effect.mapError(connectionFailure),
  );
  const supportsTimers = yield* transact(pool, "BEGIN", (query) =>
    Effect.gen(function* () {
      yield* query("SELECT pg_advisory_xact_lock(1291975088, 1)");
      return yield* checkSchema(query).pipe(
        Effect.mapError(schemaFailure("PostgreSQL")),
      );
    }),
  );
  return yield* makeTransactionService(
    (work) => transact(pool, serializable, work),
    supportsTimers,
  );
});
