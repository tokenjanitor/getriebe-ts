import {
  PersistenceError,
  recordSchemaUpdates,
  recordStoreSql,
} from "@getriebe/persistence";
import { Effect } from "effect";
import {
  type Query,
  type StorageFailure,
  StorageFault,
  storageFormatEffect,
} from "./transactions.ts";

export const checkSchema = Effect.fn("Storage.checkSchema")(function* (
  query: Query,
) {
  yield* query(recordStoreSql.createVersionTable);
  const { rows } = yield* query(recordStoreSql.readVersion);
  const statements = yield* storageFormatEffect(() =>
    recordSchemaUpdates(rows),
  );
  for (const statement of statements) yield* query(statement);
  yield* query(recordStoreSql.verifyRecordTable);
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
