import { openPostgres, openSqlite } from "@getriebe/persistence";
import type { TestContext } from "vitest";
import type { TestStorage } from "../../server-test/support/storage-fixture.ts";
import { createServer, type ServerOptions } from "../src/index.ts";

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
