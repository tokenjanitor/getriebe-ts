import { PersistenceError } from "@getriebe/persistence";
import { Effect } from "effect";
import {
  type Query,
  type StorageFailure,
  StorageFault,
} from "./transactions.ts";

// Both servers use this schema and can reopen a database created by the other.
const schemaVersion = 1;

export const checkSchema = Effect.fn("Storage.checkSchema")(function* (
  query: Query,
) {
  yield* query(`CREATE TABLE IF NOT EXISTS getriebe_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL
  )`);

  const { rows } = yield* query("SELECT version FROM getriebe_schema");
  if (rows.length === 0) {
    yield* query(`CREATE TABLE getriebe_record (
      namespace TEXT NOT NULL,
      id TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (namespace, id)
    )`);
    yield* query(
      "INSERT INTO getriebe_schema (singleton, version) VALUES (1, 1)",
    );
  } else if (rows.length !== 1 || rows[0]?.version !== schemaVersion) {
    return yield* new StorageFault({
      cause: new PersistenceError(
        "schema-incompatible",
        "Unsupported Getriebe database schema version",
      ),
    });
  }
  yield* query("SELECT namespace, id, value FROM getriebe_record WHERE 1 = 0");
});

export function schemaFailure(backend: "SQLite" | "PostgreSQL") {
  return (error: StorageFailure): StorageFailure =>
    error.cause.code !== "storage"
      ? error
      : new StorageFault({
          cause: new PersistenceError(
            "schema-incompatible",
            `Could not initialize or verify the ${backend} schema`,
            { cause: error.cause },
          ),
        });
}
