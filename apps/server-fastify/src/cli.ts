import { PersistenceError } from "@getriebe/persistence";
import {
  type BootstrapOptions,
  StartupConfigurationError,
} from "./auth/bootstrap.ts";
import { createServer, type StorageOptions } from "./server.ts";

function parseBool(name: string, defaultValue: boolean): boolean {
  switch (process.env[name]) {
    case undefined:
      return defaultValue;
    case "true":
      return true;
    case "false":
      return false;
    default:
      throw new StartupConfigurationError(`${name} must be true or false`);
  }
}

function parseStorage(): StorageOptions {
  const kind = process.env.GETRIEBE_STORAGE ?? "sqlite";
  if (kind === "sqlite") {
    const path = process.env.GETRIEBE_SQLITE_PATH;
    return path === undefined ? { kind } : { kind, path };
  }
  if (kind === "postgres") {
    const connectionString = process.env.GETRIEBE_POSTGRES_URL;
    return connectionString === undefined
      ? { kind }
      : { kind, connectionString };
  }
  throw new StartupConfigurationError(
    "GETRIEBE_STORAGE must be sqlite or postgres",
  );
}

function parsePort(): number {
  const port = process.env.GETRIEBE_PORT ?? "3000";
  if (!/^\d+$/.test(port) || Number(port) > 65_535) {
    throw new StartupConfigurationError(
      "GETRIEBE_PORT must be a TCP port number",
    );
  }
  return Number(port);
}

async function main(): Promise<void> {
  const host = process.env.GETRIEBE_HOST ?? "127.0.0.1";
  const demo = parseBool("GETRIEBE_DEMO", true);
  const secureCookies = parseBool("GETRIEBE_SECURE_COOKIES", false);
  const loopback = new Set(["127.0.0.1", "::1", "localhost"]);
  if (!loopback.has(host) && (demo || !secureCookies)) {
    throw new StartupConfigurationError(
      "A non-loopback listener requires demo mode off and Secure session cookies",
    );
  }

  const username = process.env.GETRIEBE_ADMIN_USERNAME ?? "admin";
  const password = process.env.GETRIEBE_ADMIN_PASSWORD;
  const bootstrap: BootstrapOptions =
    password === undefined
      ? { demo }
      : { demo, administrator: { username, password } };
  const port = parsePort();
  const app = await createServer({
    storage: parseStorage(),
    bootstrap,
    examples: parseBool("GETRIEBE_EXAMPLES", demo),
    secureCookies,
  });
  try {
    const address = await app.listen({ host, port });
    console.log(`Getriebe listening at ${address}`);
  } catch {
    await app.close();
    throw new StartupConfigurationError(
      "Could not listen on the configured address and port",
    );
  }

  let stopping = false;
  function stop() {
    if (stopping) {
      return;
    }
    stopping = true;
    void app.close().catch(() => {
      console.error("Getriebe could not close the server cleanly");
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

try {
  await main();
} catch (error) {
  const message =
    error instanceof PersistenceError ||
    error instanceof StartupConfigurationError
      ? error.message
      : "Could not initialize the server";
  console.error(`Getriebe startup failed: ${message}`);
  process.exitCode = 1;
}
