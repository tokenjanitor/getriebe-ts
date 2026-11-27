import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { TestContext } from "vitest";
import type { StorageOptions } from "../src/index.ts";

const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

export async function launchCli(
  t: TestContext,
  storage: StorageOptions,
  demo = true,
) {
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      GETRIEBE_HOST: "127.0.0.1",
      GETRIEBE_PORT: "0",
      GETRIEBE_DEMO: String(demo),
      GETRIEBE_EXAMPLES: String(demo),
      GETRIEBE_SECURE_COOKIES: "false",
      GETRIEBE_ADMIN_USERNAME: "admin",
      GETRIEBE_ADMIN_PASSWORD: "admin",
      GETRIEBE_STORAGE: storage.kind,
      GETRIEBE_SQLITE_PATH:
        storage.kind === "sqlite" ? storage.path : undefined,
      GETRIEBE_POSTGRES_URL:
        storage.kind === "postgres" ? storage.connectionString : undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const ready = Promise.withResolvers<string>();
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    const origin =
      /Getriebe listening at (http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(
        output,
      )?.[1];
    if (origin) ready.resolve(origin);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const within = <T>(result: Promise<T>, action: string) =>
    Promise.race([
      result,
      delay(8_000, undefined, { ref: false }).then(() => {
        throw new Error(`${action}: ${output}`);
      }),
    ]);
  async function stop() {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    const result = await within(exited, "Waiting for CLI shutdown");
    assert.deepEqual(result, { code: 0, signal: null }, output);
  }
  t.onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited;
  });
  return {
    output: () => output,
    exited: () => within(exited, "Waiting for CLI exit"),
    origin: () =>
      within(
        Promise.race([
          ready.promise,
          exited.then(() => {
            throw new Error(`CLI exited before listening: ${output}`);
          }),
        ]),
        "Waiting for CLI startup",
      ),
    stop,
  };
}
