import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPostgres, openSqlite } from "@getriebe/persistence";
import { describe, type TestContext } from "vitest";
import { postgresSchema } from "../../../packages/persistence/test-support/postgres-schema.ts";
import { createServer, type ServerOptions } from "../src/index.ts";

type TestStorage =
  | { readonly kind: "sqlite"; readonly path: string }
  | { readonly kind: "postgres"; readonly connectionString: string };

export async function sqliteStorage(
  context: TestContext,
): Promise<TestStorage> {
  const dir = await mkdtemp(join(tmpdir(), "getriebe-server-test-"));
  context.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return { kind: "sqlite", path: join(dir, "state.sqlite") };
}

export const postgresUrl = process.env.GETRIEBE_TEST_POSTGRES_URL;

export async function postgresStorage(
  context: TestContext,
): Promise<TestStorage> {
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

export async function listen(context: TestContext, options: ServerOptions) {
  const app = await createServer(options);
  context.onTestFinished(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return { origin };
}

export function openStorage(storage: TestStorage) {
  return storage.kind === "postgres"
    ? openPostgres({ connectionString: storage.connectionString })
    : openSqlite({ path: storage.path });
}
