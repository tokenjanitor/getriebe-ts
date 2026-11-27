import assert from "node:assert/strict";
import { ConfigProvider, Effect } from "effect";
import { test } from "vitest";
import { loadServerConfiguration } from "../src/configuration.ts";

function read(env: Record<string, string>) {
  return Effect.runPromise(
    loadServerConfiguration.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env),
      ),
    ),
  );
}

test("CLI configuration isolates the environment and keeps port zero and optional values", async () => {
  assert.deepEqual(await read({}), {
    address: { host: "127.0.0.1", port: 3000 },
    options: {
      storage: { kind: "sqlite" },
      bootstrap: { demo: true },
      examples: true,
      secureCookies: false,
    },
  });
  const { address, options } = await read({
    GETRIEBE_PORT: "0",
    GETRIEBE_STORAGE: "sqlite",
    GETRIEBE_SQLITE_PATH: ":memory:",
    GETRIEBE_DEMO: "false",
  });
  assert.equal(address.port, 0);
  assert.deepEqual(options.storage, { kind: "sqlite", path: ":memory:" });
  assert.deepEqual(options.bootstrap, { demo: false });
  assert.equal(options.examples, false);
});

test("CLI configuration keeps the strict spellings and non-loopback guard", async () => {
  await assert.rejects(read({ GETRIEBE_DEMO: "1" }), /must be true or false/);
  await assert.rejects(read({ GETRIEBE_PORT: "1e3" }), /must be a TCP port/);
  await assert.rejects(
    read({ GETRIEBE_HOST: "0.0.0.0", GETRIEBE_DEMO: "false" }),
    /requires demo mode off and Secure session cookies/,
  );
});
