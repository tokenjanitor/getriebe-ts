import { randomUUID } from "node:crypto";
import pg from "pg";
import type { TestContext } from "vitest";

export async function postgresSchema(
  context: TestContext,
  connectionString: string,
) {
  const name = `getriebe_test_${randomUUID().replaceAll("-", "")}`;
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${name}`);
  } catch (error) {
    await client.end();
    throw error;
  }
  context.onTestFinished(async () => {
    try {
      await client.query(`DROP SCHEMA ${name} CASCADE`);
    } finally {
      await client.end();
    }
  });
  const scoped = new URL(connectionString);
  const options = scoped.searchParams.get("options") ?? "";
  scoped.searchParams.set(
    "options",
    `${options} -c search_path=${name}`.trim(),
  );
  return { name, connectionString: scoped.href, client };
}
