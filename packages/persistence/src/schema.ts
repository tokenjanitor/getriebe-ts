import { PersistenceError } from "./contract.ts";

export type Query = (
  sql: string,
  parameters?: readonly string[],
) => Promise<{
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly changes: number;
}>;

const schemaVersion = 1;

export async function checkSchema(query: Query): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS getriebe_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL
  )`);

  const result = await query("SELECT version FROM getriebe_schema");
  if (result.rows.length === 0) {
    await query(`CREATE TABLE getriebe_record (
      namespace TEXT NOT NULL,
      id TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (namespace, id)
    )`);
    await query(
      "INSERT INTO getriebe_schema (singleton, version) VALUES (1, 1)",
    );
  } else if (
    result.rows.length !== 1 ||
    result.rows[0]?.version !== schemaVersion
  ) {
    throw new PersistenceError(
      "schema-incompatible",
      "Unsupported Getriebe database schema version",
    );
  }
  await query("SELECT namespace, id, value FROM getriebe_record WHERE 1 = 0");
}
