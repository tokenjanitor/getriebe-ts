import {
  type JsonValue,
  PersistenceError,
  type StoredRecord,
} from "./contract.ts";

const schemaVersion = 1;

// These statements and codecs define the on-disk format used by both runtimes.
export const recordStoreSql = Object.freeze({
  createVersionTable: `CREATE TABLE IF NOT EXISTS getriebe_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL
  )`,
  readVersion: "SELECT version FROM getriebe_schema",
  verifyRecordTable:
    "SELECT namespace, id, value FROM getriebe_record WHERE 1 = 0",
  get: "SELECT value FROM getriebe_record WHERE namespace = $1 AND id = $2",
  list: "SELECT id, value FROM getriebe_record WHERE namespace = $1",
  put: `INSERT INTO getriebe_record (namespace, id, value) VALUES ($1, $2, $3)
        ON CONFLICT (namespace, id) DO UPDATE SET value = excluded.value`,
  delete: "DELETE FROM getriebe_record WHERE namespace = $1 AND id = $2",
});

export function recordSchemaUpdates(
  rows: readonly Readonly<Record<string, unknown>>[],
): readonly string[] {
  if (rows.length === 0) {
    return [
      `CREATE TABLE getriebe_record (
        namespace TEXT NOT NULL,
        id TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (namespace, id)
      )`,
      `INSERT INTO getriebe_schema (singleton, version) VALUES (1, ${schemaVersion})`,
    ];
  }
  if (rows.length !== 1 || rows[0]?.version !== schemaVersion) {
    throw new PersistenceError(
      "schema-incompatible",
      "Unsupported Getriebe database schema version",
    );
  }
  return [];
}

export function recordKey(
  namespace: string,
  id: string,
): readonly [string, string] {
  checkRecordKey(namespace);
  checkRecordKey(id);
  return [namespace, id];
}

export function checkRecordKey(value: string): void {
  if (
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > 512 ||
    value.includes("\0") ||
    !value.isWellFormed()
  ) {
    throw new PersistenceError(
      "invalid-use",
      "Storage namespaces and IDs must be nonempty Unicode strings of at most 512 UTF-8 bytes and cannot contain NUL",
    );
  }
}

export function encodeRecordValue(value: JsonValue): string {
  try {
    const encoded = JSON.stringify(value, (_key, child: unknown) => {
      if (typeof child === "number" && !Number.isFinite(child)) {
        throw new TypeError("Non-finite numbers are not JSON values");
      }
      if (
        child === undefined ||
        typeof child === "function" ||
        typeof child === "symbol"
      ) {
        throw new TypeError("Unsupported JSON value");
      }
      return child;
    });
    return encoded;
  } catch (cause) {
    throw new PersistenceError(
      "invalid-use",
      "Record cannot be represented as JSON",
      { cause },
    );
  }
}

export function decodeRecordValue(value: unknown): JsonValue {
  if (typeof value !== "string") {
    throw new PersistenceError(
      "storage",
      "Stored record value is not JSON text",
    );
  }
  try {
    return JSON.parse(value) as JsonValue;
  } catch (cause) {
    throw new PersistenceError(
      "storage",
      "Stored record contains invalid JSON",
      { cause },
    );
  }
}

export function decodeStoredRecords(
  rows: readonly Readonly<Record<string, unknown>>[],
): readonly StoredRecord[] {
  return rows
    .map((row) => {
      if (typeof row.id !== "string") {
        throw new PersistenceError("storage", "Invalid stored record ID");
      }
      return { id: row.id, value: decodeRecordValue(row.value) };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
