import { recordSchemaUpdates, recordStoreSql } from "./record-format.ts";

export type Query = (
  sql: string,
  parameters?: readonly string[],
) => Promise<{
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly changes: number;
}>;

export async function checkSchema(query: Query): Promise<void> {
  await query(recordStoreSql.createVersionTable);
  const { rows } = await query(recordStoreSql.readVersion);
  for (const statement of recordSchemaUpdates(rows)) await query(statement);
  await query(recordStoreSql.verifyRecordTable);
}
