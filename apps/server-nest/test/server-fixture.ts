import { openPostgres, openSqlite } from "@getriebe/persistence";
import type { TestContext } from "vitest";
import type { TestStorage } from "../../server-test/support/storage-fixture.ts";
import { createServer, type ServerOptions } from "../src/index.ts";

export async function listen(t: TestContext, options: ServerOptions) {
  const app = await createServer(options);
  t.onTestFinished(() => app.close());
  await app.listen(0, "127.0.0.1");
  return { app, origin: await app.getUrl() };
}

export function openStorage(storage: TestStorage) {
  return storage.kind === "postgres"
    ? openPostgres({ connectionString: storage.connectionString })
    : openSqlite({ path: storage.path });
}
