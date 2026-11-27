import { DatabaseSync } from "node:sqlite";
import { type Persistence, PersistenceError } from "./contract.ts";
import { createPersistence } from "./persistence.ts";
import { checkSchema, type Query } from "./schema.ts";

export interface SqliteOptions {
  readonly path?: string;
}

export async function openSqlite(
  options: SqliteOptions = {},
): Promise<Persistence> {
  const path = options.path ?? "./getriebe.sqlite";
  if (path.length === 0) {
    throw new PersistenceError("invalid-use", "SQLite path must be nonempty");
  }
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(path, { timeout: 0, allowExtension: false });
  } catch (cause) {
    throw new PersistenceError(
      "unavailable",
      "Could not open the SQLite database",
      { cause },
    );
  }

  const query: Query = async (sql, parameters = []) => {
    try {
      const statement = database.prepare(sql);
      const bindings = Object.fromEntries(
        parameters.map((parameter, index) => [`$${index + 1}`, parameter]),
      );
      if (sql.startsWith("SELECT")) {
        return { rows: statement.all(bindings), changes: 0 };
      }
      return { rows: [], changes: Number(statement.run(bindings).changes) };
    } catch (cause) {
      throw sqliteError(cause);
    }
  };

  async function transact<T>(work: (query: Query) => Promise<T>): Promise<T> {
    try {
      database.exec("BEGIN IMMEDIATE");
    } catch (cause) {
      throw sqliteError(cause);
    }
    try {
      const value = await work(query);
      try {
        database.exec("COMMIT");
      } catch (cause) {
        if (!database.isTransaction) {
          throw new PersistenceError(
            "commit-unknown",
            "SQLite commit could not be confirmed",
            { cause },
          );
        }
        throw sqliteError(cause);
      }
      return value;
    } catch (error) {
      try {
        if (database.isTransaction) {
          database.exec("ROLLBACK");
        }
      } catch (rollback) {
        throw new PersistenceError(
          "storage",
          "Could not roll back the SQLite transaction",
          {
            cause: new AggregateError([error, rollback]),
          },
        );
      }
      throw error;
    }
  }

  try {
    database.exec("PRAGMA synchronous = FULL");
    await transact(checkSchema);
  } catch (cause) {
    database.close();
    if (cause instanceof PersistenceError && cause.code !== "storage") {
      throw cause;
    }
    throw new PersistenceError(
      "schema-incompatible",
      "Could not initialize or verify the SQLite schema",
      { cause },
    );
  }

  let tail: Promise<unknown> = Promise.resolve();
  return createPersistence(
    {
      adapter: "sqlite",
      isolation: "serialized-sqlite-writers",
      survivesOrderedRestart: path !== ":memory:",
    },
    (work) => {
      const result = tail.then(() => transact(work));
      tail = result.catch(() => undefined);
      return result;
    },
    async () => {
      try {
        database.close();
      } catch (cause) {
        throw sqliteError(cause);
      }
    },
  );
}

function sqliteError(cause: unknown): PersistenceError {
  const number =
    cause instanceof Error &&
    "errcode" in cause &&
    typeof cause.errcode === "number"
      ? cause.errcode & 0xff
      : undefined;
  if (number === 5 || number === 6) {
    return new PersistenceError("conflict", "The SQLite database is busy", {
      cause,
    });
  }
  if (number === 14) {
    return new PersistenceError(
      "unavailable",
      "Could not access the SQLite database",
      { cause },
    );
  }
  return new PersistenceError("storage", "SQLite storage operation failed", {
    cause,
  });
}
