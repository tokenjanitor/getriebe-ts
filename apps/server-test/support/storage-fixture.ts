import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, type TestContext } from "vitest";
import { postgresSchema } from "../../../packages/persistence/test-support/postgres-schema.ts";

export type TestStorage =
  | { readonly kind: "sqlite"; readonly path: string }
  | { readonly kind: "postgres"; readonly connectionString: string };

export async function sqliteStorage(
  context: TestContext,
): Promise<Extract<TestStorage, { kind: "sqlite" }>> {
  const dir = await mkdtemp(join(tmpdir(), "getriebe-server-test-"));
  context.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return { kind: "sqlite", path: join(dir, "state.sqlite") };
}

export const postgresUrl = process.env.GETRIEBE_TEST_POSTGRES_URL;

export async function postgresStorage(
  context: TestContext,
): Promise<Extract<TestStorage, { kind: "postgres" }>> {
  if (!postgresUrl) throw new Error("GETRIEBE_TEST_POSTGRES_URL is required");
  const schema = await postgresSchema(context, postgresUrl);
  return { kind: "postgres", connectionString: schema.connectionString };
}

export function durableStorageSuite(
  name: string,
  cases: (storage: (context: TestContext) => Promise<TestStorage>) => void,
) {
  describe(`${name} with SQLite`, () => cases(sqliteStorage));
  describe.skipIf(!postgresUrl)(`${name} with PostgreSQL`, () =>
    cases(postgresStorage),
  );
}
