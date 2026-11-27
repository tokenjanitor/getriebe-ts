import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  openPostgres,
  openSqlite,
  type Persistence,
  PersistenceError,
} from "@getriebe/persistence";
import {
  type BootstrapOptions,
  bootstrapAccounts,
  StartupConfigurationError,
} from "./auth/bootstrap.ts";
import type { LoginIdentityProvider } from "./auth/identity.ts";
import { bootstrapDemoModels, demoServiceHandlers } from "./demo.ts";
import { BrowserSessions } from "./http/sessions.ts";
import { authorizedProcessVersionIds } from "./instances/access.ts";
import {
  configureModelRegistry,
  type ModelRegistryConfiguration,
  type ModelRegistryOptions,
} from "./models/registry.ts";
import type { ServiceHandler } from "./services/handlers.ts";
import { ServiceRunner } from "./services/runner.ts";

export type StorageOptions =
  | { readonly kind: "sqlite"; readonly path?: string }
  | { readonly kind: "postgres"; readonly connectionString?: string };

export interface ServerOptions {
  readonly storage?: StorageOptions;
  readonly examples?: boolean;
  readonly persistence?: Persistence;
  readonly bootstrap?: BootstrapOptions;
  readonly secureCookies?: boolean;
  readonly loginIdentityProvider?: LoginIdentityProvider;
  readonly modelRegistry?: ModelRegistryOptions;
  readonly serviceHandlers?: ReadonlyMap<string, ServiceHandler>;
}

export interface ServerRuntime {
  readonly persistence: Persistence;
  readonly loginIdentityProvider: LoginIdentityProvider | undefined;
  readonly modelRegistry: ModelRegistryConfiguration;
  readonly sessions: BrowserSessions;
  readonly runner: ServiceRunner;
  onApplicationShutdown(): Promise<void>;
}

async function openStorage(
  options: StorageOptions | undefined,
): Promise<Persistence> {
  if (options?.kind === "postgres") {
    return openPostgres({
      connectionString:
        options.connectionString ??
        "postgresql://postgres:postgres@127.0.0.1:55432/getriebe",
    });
  }
  const path = options?.path ?? "./.getriebe-nest/getriebe.sqlite";
  if (path && path !== ":memory:") {
    try {
      await mkdir(dirname(path), { recursive: true });
    } catch (cause) {
      throw new PersistenceError(
        "unavailable",
        "Could not create the SQLite data directory",
        { cause },
      );
    }
  }
  return openSqlite({ path });
}

export async function createRuntime(
  options: ServerOptions,
): Promise<ServerRuntime> {
  if (options.persistence !== undefined && options.storage !== undefined)
    throw new StartupConfigurationError(
      "Supply either a persistence instance or storage settings",
    );
  if (options.examples === true && options.bootstrap?.demo === false)
    throw new StartupConfigurationError("Demo models require demo mode");

  const persistence =
    options.persistence ?? (await openStorage(options.storage));
  const sessions = new BrowserSessions(options.secureCookies ?? false);
  const handlers = new Map(options.serviceHandlers);
  if (options.examples === true) {
    for (const [name, handler] of demoServiceHandlers) {
      if (!handlers.has(name)) handlers.set(name, handler);
    }
  }
  const runner = new ServiceRunner({
    persistence,
    handlers,
    reportError: () => console.error("Service task state could not be saved"),
  });
  const modelRegistry = configureModelRegistry({
    ...options.modelRegistry,
    serviceHandlerContracts: handlers,
    authorizedVersionIds: async (tx, actor) => {
      const versionIds = await authorizedProcessVersionIds(tx, actor);
      const extraIds = await options.modelRegistry?.authorizedVersionIds?.(
        tx,
        actor,
      );
      return extraIds === undefined
        ? versionIds
        : new Set([...versionIds, ...extraIds]);
    },
  });

  let closing: Promise<void> | undefined;
  const runtime: ServerRuntime = {
    persistence,
    sessions,
    runner,
    modelRegistry,
    loginIdentityProvider: options.loginIdentityProvider,
    onApplicationShutdown() {
      closing ??= (async () => {
        sessions.close();
        try {
          await runner.close();
        } finally {
          if (options.persistence === undefined) await persistence.close();
        }
      })();
      return closing;
    },
  };
  try {
    await bootstrapAccounts(persistence, options.bootstrap ?? {});
    await runner.recoverInterrupted();
    if (options.examples === true)
      await bootstrapDemoModels(persistence, modelRegistry);
    return runtime;
  } catch (error) {
    await runtime.onApplicationShutdown();
    throw error;
  }
}
