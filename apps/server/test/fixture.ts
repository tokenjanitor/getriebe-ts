import { Effect, Exit, Scope } from "effect";
import type { TestContext } from "vitest";
import type { TestStorage } from "../../server-test/support/storage-fixture.ts";
import { makeServer, type ServerOptions } from "../src/index.ts";
import { openPostgres } from "../src/persistence/postgres.ts";
import { openSqlite } from "../src/persistence/sqlite.ts";

async function inScope<A, E>(initialize: Effect.Effect<A, E, Scope.Scope>) {
  const scope = Scope.makeUnsafe();
  const value = await Effect.runPromise(
    Scope.provide(initialize, scope).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void,
      ),
    ),
  );
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
  return { value, close };
}

export async function createServer(options: ServerOptions) {
  const { value, close } = await inScope(makeServer(options));
  return {
    close,
    listen: (address: Parameters<typeof value.listen>[0]) =>
      Effect.runPromise(value.listen(address)),
  };
}

export async function listen(context: TestContext, options: ServerOptions) {
  const app = await createServer(options);
  context.onTestFinished(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return { origin };
}

export async function openStorage(storage: TestStorage) {
  const { value, close } = await inScope(
    storage.kind === "postgres"
      ? openPostgres({ connectionString: storage.connectionString })
      : openSqlite({ path: storage.path }),
  );
  return { transactions: value, close };
}
