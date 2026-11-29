import {
  PersistenceError,
  recordSchemaUpdates,
  recordStoreSql,
} from "@getriebe/persistence";
import { Effect } from "effect";
import {
  createDueIndex,
  createIntermediateDueIndex,
  createIntermediateTimers,
  createTimerTable,
  verifyTimerTable,
} from "./timers.ts";
import {
  type Query,
  type StorageFailure,
  StorageFault,
  storageFormatEffect,
} from "./transactions.ts";

const intermediateTimerSchemaKey = [
  "server-schema",
  "intermediate-timers-v1",
] as const;
const workflowTimerSchemaKey = ["server-schema", "workflow-timers-v1"] as const;
const timerSchemaKey = ["server-schema", "user-task-timers-v1"] as const;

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
  if (statements.length !== 0) {
    yield* query(createTimerTable);
    yield* query(createDueIndex);
    yield* query(recordStoreSql.put, [...timerSchemaKey, "true"]);
  }
  const marker = yield* query(recordStoreSql.get, timerSchemaKey);
  if (marker.rows.length === 0) return false;
  const intermediateMarker = yield* query(
    recordStoreSql.get,
    intermediateTimerSchemaKey,
  );
  if (intermediateMarker.rows.length === 0) {
    yield* query(createIntermediateTimers);
    yield* query(createIntermediateDueIndex);
    yield* query(recordStoreSql.put, [...intermediateTimerSchemaKey, "true"]);
  }
  const workflowMarker = yield* query(
    recordStoreSql.get,
    workflowTimerSchemaKey,
  );
  if (workflowMarker.rows.length === 0) {
    yield* query(
      "ALTER TABLE getriebe_intermediate_timer RENAME TO getriebe_workflow_timer",
    );
    yield* query(recordStoreSql.put, [...workflowTimerSchemaKey, "true"]);
  }
  yield* query(verifyTimerTable);
  return true;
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
