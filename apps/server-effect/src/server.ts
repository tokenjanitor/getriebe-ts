import { mkdir } from "node:fs/promises";
import { createServer as createNodeServer } from "node:http";
import { dirname } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import {
  openPostgres,
  openSqlite,
  type Persistence,
  PersistenceError,
} from "@getriebe/persistence";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter, HttpServerError } from "effect/http";
import {
  type BootstrapOptions,
  bootstrapAccounts,
  StartupConfigurationError,
} from "./auth/bootstrap.ts";
import { bootstrapDemoModels, demoServiceHandlers } from "./demo.ts";
import { registerAdminRoutes } from "./http/admin.ts";
import { registerAdminProblemRoutes } from "./http/admin-problems.ts";
import { type LoginIdentityProvider, registerAuthRoutes } from "./http/auth.ts";
import { healthRoutes } from "./http/health.ts";
import { registerInstanceRoutes } from "./http/instances.ts";
import {
  configureModelRegistry,
  type ModelRegistryOptions,
  registerModelRoutes,
} from "./http/models.ts";
import { HttpProblem, toProblem } from "./http/problems.ts";
import { registerServiceTaskRoutes } from "./http/service-tasks.ts";
import { problemResponse, Routes } from "./http/transport.ts";
import { registerWorklistRoutes } from "./http/worklist.ts";
import { authorizedProcessVersionIds } from "./instances/access.ts";
import { makeTransactions, Transactions } from "./persistence/transactions.ts";
import type { ServiceHandler } from "./services/handlers.ts";
import { makeServiceRunner, type ServiceRunner } from "./services/runner.ts";
import { canViewInstance, startTaskAttempt } from "./worklist/service.ts";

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

export interface Server {
  listen(options: {
    readonly host: string;
    readonly port: number;
  }): Promise<string>;
  close(): Promise<void>;
}

const Storage = Context.Service<Persistence>("getriebe/server-effect/Storage");
const Dispatch = Context.Service<ServiceRunner>(
  "getriebe/server-effect/Dispatch",
);

export const defaultPostgresUrl =
  "postgresql://postgres:postgres@127.0.0.1:55432/getriebe_effect";

async function openStorage(
  options: StorageOptions | undefined,
): Promise<Persistence> {
  if (options?.kind === "postgres") {
    return openPostgres({
      connectionString: options.connectionString ?? defaultPostgresUrl,
    });
  }
  const path = options?.path ?? "./.getriebe-effect/getriebe.sqlite";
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
): Promise<Server> {
  if (options.persistence !== undefined && options.storage !== undefined) {
    throw new StartupConfigurationError(
      "Supply either a persistence instance or storage settings",
    );
  }
  if (options.examples === true && options.bootstrap?.demo === false) {
    throw new StartupConfigurationError("Demo models require demo mode");
  }

  const scope = Scope.makeUnsafe();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Scope.provide(effect, scope));

  const handlers = new Map(options.serviceHandlers);
  if (options.examples === true) {
    for (const [name, handler] of demoServiceHandlers) {
      if (!handlers.has(name)) handlers.set(name, handler);
    }
  }
  const storage = Layer.effect(
    Storage,
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          options.persistence === undefined
            ? openStorage(options.storage)
            : Promise.resolve(options.persistence),
        catch: (cause) => cause,
      }),
      (persistence) =>
        options.persistence === undefined
          ? Effect.promise(() => persistence.close())
          : Effect.void,
    ).pipe(
      Effect.tap((persistence) =>
        Effect.tryPromise({
          try: () => bootstrapAccounts(persistence, options.bootstrap ?? {}),
          catch: (cause) => cause,
        }),
      ),
    ),
  );
  const transactions = Layer.effect(
    Transactions,
    Effect.map(Storage, makeTransactions),
  );
  const dispatch = Layer.effect(
    Dispatch,
    Effect.gen(function* () {
      const persistence = yield* Storage;
      return yield* makeServiceRunner({ persistence, handlers }).pipe(
        Effect.mapError((error) => error.cause),
      );
    }),
  );
  const resources = Layer.merge(transactions, dispatch).pipe(
    Layer.provideMerge(storage),
  );

  try {
    const services = await run(Layer.buildWithScope(resources, scope));
    const persistence = Context.get(services, Storage);
    const runner = Context.get(services, Dispatch);
    const app = new Routes(options.secureCookies ?? false, runner.wake);
    app.get("/api/v1/session/csrf", { requestsPerMinute: 60 }, (request) => ({
      csrfToken: request.session.csrf(),
    }));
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
    registerModelRoutes(app, persistence, modelRegistry);
    registerInstanceRoutes(app, persistence, modelRegistry);
    registerServiceTaskRoutes(app, persistence);
    registerWorklistRoutes(
      app,
      persistence,
      {
        canViewInstance,
        startAttempt: startTaskAttempt,
      },
      Context.get(services, Transactions),
    );
    const routes = Layer.merge(app.layer, healthRoutes(persistence)).pipe(
      Layer.provide(NodeHttpServer.layerHttpServices),
    );
    let started = false;
    return {
      close,
      async listen(address) {
        if (started || closing !== undefined) {
          throw new StartupConfigurationError(
            "Server already started or closed",
          );
        }
        started = true;
        return run(
          Effect.gen(function* () {
            const handler = yield* HttpRouter.toHttpEffect(routes);
            const server = yield* NodeHttpServer.make(
              () => createNodeServer(),
              address,
            );
            yield* server.serve(
              handler.pipe(
                Effect.catch((error) => {
                  if (
                    error instanceof HttpServerError.HttpServerError &&
                    error.reason instanceof HttpServerError.RouteNotFound
                  ) {
                    return Effect.succeed(
                      problemResponse(
                        new HttpProblem(404, "not-found", "Resource not found"),
                      ),
                    );
                  }
                  return Effect.succeed(problemResponse(toProblem(error)));
                }),
              ),
            );
            yield* runner.wake;
            if (server.address._tag === "UnixPathAddress") {
              return yield* Effect.fail(
                new StartupConfigurationError("Expected a TCP listener"),
              );
            }
            const host = address.host.includes(":")
              ? `[${address.host}]`
              : address.host;
            return `http://${host}:${server.address.port}`;
          }),
        );
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
