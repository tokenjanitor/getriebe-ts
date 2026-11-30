import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { TestContext } from "vitest";
import type { TestStorage } from "./storage-fixture.ts";

const entry =
  process.env.GETRIEBE_TEST_SERVER_ENTRY ??
  fileURLToPath(new URL("../../server/dist/cli.js", import.meta.url));

interface ProcessOptions {
  readonly demo?: boolean;
  readonly examples?: boolean;
  readonly secureCookies?: boolean;
  readonly javascriptScripts?: boolean;
  readonly javascriptTimeoutMs?: number;
  readonly httpConnections?: readonly {
    readonly name: string;
    readonly baseUrl: string;
    readonly auth?: {
      readonly secretEnv: string;
      readonly header: string;
      readonly format: "raw" | "bearer";
    };
  }[];
  readonly httpConnectionSecrets?: Readonly<Record<string, string>>;
  readonly messageSenderGrants?: readonly {
    readonly accountId: string;
    readonly messages: readonly { namespace: string; id: string }[];
  }[];
}

const memory = { kind: "sqlite", path: ":memory:" } as const;

export function startCli(
  t: TestContext,
  storage: TestStorage = memory,
  options: ProcessOptions = {},
): Promise<string> {
  return launchCli(t, storage, { examples: false, ...options }).origin();
}

export function launchCli(
  t: TestContext,
  storage: TestStorage,
  {
    demo = true,
    examples = demo,
    secureCookies = false,
    javascriptScripts = false,
    javascriptTimeoutMs,
    messageSenderGrants,
    httpConnections,
    httpConnectionSecrets,
  }: ProcessOptions = {},
) {
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      ...httpConnectionSecrets,
      GETRIEBE_HTTP_CONNECTIONS:
        httpConnections === undefined
          ? undefined
          : JSON.stringify(httpConnections),
      GETRIEBE_HOST: "127.0.0.1",
      GETRIEBE_PORT: "0",
      GETRIEBE_DEMO: String(demo),
      GETRIEBE_EXAMPLES: String(examples),
      GETRIEBE_SECURE_COOKIES: String(secureCookies),
      GETRIEBE_JAVASCRIPT_SCRIPT_TASKS: String(javascriptScripts),
      GETRIEBE_JAVASCRIPT_SCRIPT_TIMEOUT_MS:
        javascriptTimeoutMs === undefined
          ? undefined
          : String(javascriptTimeoutMs),
      GETRIEBE_MESSAGE_SENDER_GRANTS:
        messageSenderGrants === undefined
          ? undefined
          : JSON.stringify(messageSenderGrants),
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
  const running = () => child.exitCode === null && child.signalCode === null;
  async function stop() {
    if (running()) child.kill("SIGTERM");
    const result = await within(exited, "Waiting for CLI shutdown");
    assert.deepEqual(result, { code: 0, signal: null }, output);
  }
  t.onTestFinished(async () => {
    if (running()) {
      try {
        await stop();
      } finally {
        if (running()) child.kill("SIGKILL");
        await exited;
      }
    }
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
