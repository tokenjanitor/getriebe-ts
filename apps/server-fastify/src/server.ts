import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import session from "@fastify/session";
import {
  openPostgres,
  openSqlite,
  type Persistence,
  PersistenceError,
} from "@getriebe/persistence";
import fastify, { type FastifyInstance } from "fastify";
import {
  type BootstrapOptions,
  bootstrapAccounts,
  hasInitialized,
  StartupConfigurationError,
} from "./auth/bootstrap.ts";
import { bootstrapDemoModels, demoServiceHandlers } from "./demo.ts";
import { registerAdminRoutes } from "./http/admin.ts";
import { registerAdminProblemRoutes } from "./http/admin-problems.ts";
import {
  type LoginIdentityProvider,
  registerAuthRoutes,
  requireActor,
  sessionDurationMs,
} from "./http/auth.ts";
import { registerBrowserSession } from "./http/browser-session.ts";
import { registerInstanceRoutes } from "./http/instances.ts";
import {
  configureModelRegistry,
  type ModelRegistryConfiguration,
  type ModelRegistryOptions,
  registerModelRoutes,
} from "./http/models.ts";
import { registerProblems } from "./http/problems.ts";
import { registerServiceTaskRoutes } from "./http/service-tasks.ts";
import { registerWorklistRoutes } from "./http/worklist.ts";
import { authorizedProcessVersionIds } from "./instances/access.ts";
import type { ServiceHandler } from "./services/handlers.ts";
import { ServiceRunner } from "./services/runner.ts";
import {
  canViewInstance,
  completeUserTask,
  startTaskAttempt,
} from "./worklist/service.ts";

export type StorageOptions =
  | { readonly kind: "sqlite"; readonly path?: string }
  | { readonly kind: "postgres"; readonly connectionString?: string };

export interface ServerServices {
  readonly persistence: Persistence;
  readonly requireActor: typeof requireActor;
  readonly modelRegistry: ModelRegistryConfiguration;
}

export interface ServerOptions {
  readonly storage?: StorageOptions;
  readonly examples?: boolean;
  readonly persistence?: Persistence;
  readonly bootstrap?: BootstrapOptions;
  readonly secureCookies?: boolean;
  readonly loginIdentityProvider?: LoginIdentityProvider;
  readonly modelRegistry?: ModelRegistryOptions;
  readonly serviceHandlers?: ReadonlyMap<string, ServiceHandler>;
  readonly registerRoutes?: (
    app: FastifyInstance,
    services: ServerServices,
  ) => Promise<void> | void;
}

const sessionCookie = "getriebe_session";
export const defaultPostgresUrl =
  "postgresql://postgres:postgres@127.0.0.1:55432/getriebe";

async function openStorage(
  options: StorageOptions | undefined,
): Promise<Persistence> {
  if (options?.kind === "postgres") {
    return openPostgres({
      connectionString: options.connectionString ?? defaultPostgresUrl,
    });
  }
  const path = options?.path ?? "./getriebe.sqlite";
  if (path !== ":memory:" && path !== "") {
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

export async function createServer(
  options: ServerOptions = {},
): Promise<FastifyInstance> {
  if (options.persistence !== undefined && options.storage !== undefined) {
    throw new StartupConfigurationError(
      "Supply either a persistence instance or storage settings",
    );
  }

  if (options.examples === true && options.bootstrap?.demo === false) {
    throw new StartupConfigurationError("Demo models require demo mode");
  }
  const secureCookies = options.secureCookies ?? false;
  const app = fastify({
    trustProxy: secureCookies ? "loopback" : false,
    ajv: {
      customOptions: {
        coerceTypes: false,
        removeAdditional: false,
        useDefaults: false,
      },
    },
  });

  const persistence =
    options.persistence ?? (await openStorage(options.storage));
  const handlers = new Map(options.serviceHandlers);
  if (options.examples === true) {
    for (const [name, handler] of demoServiceHandlers) {
      if (!handlers.has(name)) handlers.set(name, handler);
    }
  }
  const runner = new ServiceRunner({
    persistence,
    handlers,
    reportError: () => app.log.error("Service task state could not be saved"),
  });
  app.addHook("onClose", async () => {
    try {
      await runner.close();
    } finally {
      if (options.persistence === undefined) await persistence.close();
    }
  });

  try {
    await bootstrapAccounts(persistence, options.bootstrap ?? {});
    await runner.recoverInterrupted();
    registerProblems(app);

    await app.register(cookie);
    await app.register(session, {
      secret: randomBytes(32).toString("base64url"),
      cookieName: sessionCookie,
      cookie: {
        path: "/api/v1",
        httpOnly: true,
        secure: secureCookies,
        sameSite: "strict",
        maxAge: sessionDurationMs,
      },
      rolling: false,
      saveUninitialized: false,
    });
    await app.register(rateLimit, { global: false });
    await registerBrowserSession(app);

    registerAuthRoutes(app, persistence, options.loginIdentityProvider);
    registerAdminRoutes(app, persistence);
    registerAdminProblemRoutes(app, persistence);
    const modelRegistry = configureModelRegistry({
      ...options.modelRegistry,
      serviceHandlerContracts: handlers,
      authorizedVersionIds: async (tx, actor) => {
        const instanceVersions = await authorizedProcessVersionIds(tx, actor);
        const additionalVersions =
          await options.modelRegistry?.authorizedVersionIds?.(tx, actor);
        return additionalVersions === undefined
          ? instanceVersions
          : new Set([...instanceVersions, ...additionalVersions]);
      },
    });
    if (options.examples === true)
      await bootstrapDemoModels(persistence, modelRegistry);
    await app.register(async (scope) =>
      registerModelRoutes(scope, persistence, modelRegistry),
    );
    registerInstanceRoutes(app, persistence, modelRegistry);
    registerServiceTaskRoutes(app, persistence);
    app.addHook("onResponse", (request, reply, done) => {
      if (
        request.method === "POST" &&
        reply.statusCode < 400 &&
        reply.statusCode >= 200
      )
        runner.wake();
      done();
    });
    registerWorklistRoutes(app, persistence, {
      canViewInstance,
      complete: completeUserTask,
      startAttempt: startTaskAttempt,
    });
    app.get("/api/v1/health/ready", async (_request, reply) => {
      let ready: boolean;
      try {
        ready = await persistence.transaction(hasInitialized);
      } catch {
        ready = false;
      }

      reply.code(ready ? 200 : 503).header("Cache-Control", "no-store");
      return { ready };
    });

    await options.registerRoutes?.(app, {
      persistence,
      requireActor,
      modelRegistry,
    });
    await app.ready();
    runner.wake();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}
