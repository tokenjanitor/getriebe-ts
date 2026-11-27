import pg, { type PoolClient } from "pg";
import { type Persistence, PersistenceError } from "./contract.ts";
import { createPersistence } from "./persistence.ts";
import { checkSchema, type Query } from "./schema.ts";

export interface PostgresOptions {
  readonly connectionString: string;
}

export async function openPostgres(
  options: PostgresOptions,
): Promise<Persistence> {
  if (options.connectionString.trim() === "") {
    throw new PersistenceError(
      "invalid-use",
      "A PostgreSQL connection string is required",
    );
  }

  let pool: pg.Pool;
  try {
    pool = new pg.Pool({
      connectionString: options.connectionString,
      connectionTimeoutMillis: 5_000,
    });
  } catch (cause) {
    throw new PersistenceError(
      "unavailable",
      "Invalid PostgreSQL connection settings",
      { cause },
    );
  }
  // A failed idle client is discarded by the pool. New requests get a new client
  // or a typed connection failure instead of a process-wide unhandled event.
  pool.on("error", () => {});

  try {
    await transaction(pool, "BEGIN", async (query) => {
      // Serialize bootstrap on a fixed application lock key within this database.
      await query("SELECT pg_advisory_xact_lock(1291975088, 1)");
      try {
        await checkSchema(query);
      } catch (cause) {
        if (cause instanceof PersistenceError && cause.code !== "storage") {
          throw cause;
        }
        throw new PersistenceError(
          "schema-incompatible",
          "Could not initialize or verify the PostgreSQL schema",
          { cause },
        );
      }
    });
  } catch (error) {
    await pool.end();
    throw error;
  }

  return createPersistence(
    {
      adapter: "postgres",
      isolation: "serializable",
      survivesOrderedRestart: true,
    },
    (work) => transaction(pool, "BEGIN ISOLATION LEVEL SERIALIZABLE", work),
    async () => {
      try {
        await pool.end();
      } catch (cause) {
        throw postgresError(cause);
      }
    },
  );
}

async function transaction<T>(
  pool: pg.Pool,
  begin: string,
  work: (query: Query) => Promise<T>,
): Promise<T> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (cause) {
    throw new PersistenceError(
      "unavailable",
      "Could not connect to PostgreSQL",
      { cause },
    );
  }

  let lost: Error | undefined;
  let discard = false;
  const onError = (error: Error) => {
    lost = error;
  };
  client.on("error", onError);

  const query: Query = async (sql, parameters = []) => {
    try {
      const result = await client.query<Readonly<Record<string, unknown>>>(
        sql,
        [...parameters],
      );
      return { rows: result.rows, changes: result.rowCount ?? 0 };
    } catch (cause) {
      throw postgresError(cause);
    }
  };

  try {
    await query(begin);
    try {
      const result = await work(query);
      if (lost !== undefined) {
        throw postgresError(lost);
      }
      await commit(client);
      return result;
    } catch (error) {
      try {
        if (lost === undefined) {
          await client.query("ROLLBACK");
        }
      } catch {
        discard = true;
      }
      throw error;
    }
  } finally {
    client.off("error", onError);
    client.release(discard || lost !== undefined);
  }
}

async function commit(client: PoolClient): Promise<void> {
  let result: pg.QueryResult;
  try {
    result = await client.query("COMMIT");
  } catch (cause) {
    const code = cause instanceof pg.DatabaseError ? cause.code : undefined;
    if (
      code?.startsWith("23") ||
      (code?.startsWith("40") && code !== "40003")
    ) {
      throw postgresError(cause);
    }
    throw new PersistenceError(
      "commit-unknown",
      "PostgreSQL commit could not be confirmed",
      { cause },
    );
  }
  if (result.command !== "COMMIT") {
    throw new PersistenceError(
      "storage",
      "PostgreSQL rejected the transaction at commit",
    );
  }
}

function postgresError(cause: unknown): PersistenceError {
  const code =
    cause instanceof Error && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : undefined;
  if (code === "40001" || code === "40P01" || code === "55P03") {
    return new PersistenceError(
      "conflict",
      "The PostgreSQL transaction conflicted with another transaction",
      { cause },
    );
  }
  if (
    code?.startsWith("08") ||
    code === "57P01" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED"
  ) {
    return new PersistenceError(
      "unavailable",
      "PostgreSQL connection unavailable",
      { cause },
    );
  }
  return new PersistenceError(
    "storage",
    "PostgreSQL storage operation failed",
    { cause },
  );
}
