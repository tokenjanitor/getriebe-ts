import { createServer as createNodeServer } from "node:http";
import { dirname } from "node:path";
import { NodeFileSystem, NodeHttpServer } from "@effect/platform-node";
import {
  openPostgres,
  openSqlite,
  type Persistence,
  PersistenceError,
} from "@getriebe/persistence";
import { Clock, Context, Effect, Exit, FileSystem, Layer, Scope } from "effect";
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
import {
  makeTransactions,
  storageOperation,
  Transactions,
} from "./persistence/transactions.ts";
import type { ServiceHandler } from "./services/handlers.ts";
import { makeServiceRunner } from "./services/runner.ts";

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
export const defaultPostgresUrl =
  "postgresql://postgres:postgres@127.0.0.1:55432/getriebe_effect";

const openStorage = Effect.fn("Server.openStorage")(function* (
  options: StorageOptions | undefined,
) {
  if (options?.kind === "postgres") {
    return yield* storageOperation(() =>
      openPostgres({
        connectionString: options.connectionString ?? defaultPostgresUrl,
      }),
    ).pipe(Effect.mapError(({ cause }) => cause));
  }

  const path = options?.path ?? "./.getriebe-effect/getriebe.sqlite";
  if (path !== ":memory:" && path !== "") {
    const filesystem = yield* FileSystem.FileSystem;
    yield* filesystem
      .makeDirectory(dirname(path), { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PersistenceError(
              "unavailable",
              "Could not create the SQLite data directory",
              { cause },
            ),
        ),
      );
  }
  return yield* storageOperation(() => openSqlite({ path })).pipe(
    Effect.mapError(({ cause }) => cause),
  );
});

export const makeServer = Effect.fn("Server.make")(function* (
  options: ServerOptions = {},
) {
  if (options.persistence !== undefined && options.storage !== undefined) {
    return yield* Effect.fail(
      new StartupConfigurationError(
        "Supply either a persistence instance or storage settings",
      ),
    );
  }
  if (options.examples === true && options.bootstrap?.demo === false) {
    return yield* Effect.fail(
      new StartupConfigurationError("Demo models require demo mode"),
    );
  }

  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const provided = options.persistence;
  const storage = Layer.effect(
    Storage,
    provided === undefined
      ? Effect.acquireRelease(
          openStorage(options.storage).pipe(
            Effect.provide(NodeFileSystem.layer),
          ),
          (persistence) => Effect.promise(() => persistence.close()),
        )
      : Effect.succeed(provided),
  );
  const resources = Layer.effect(
    Transactions,
    Effect.map(Storage, makeTransactions),
  ).pipe(Layer.provide(storage));
  const services = yield* Layer.build(resources);
  const transactions = Context.get(services, Transactions);

  const handlers = new Map(options.serviceHandlers);
  if (options.examples === true) {
    for (const [name, handler] of demoServiceHandlers) {
      if (!handlers.has(name)) handlers.set(name, handler);
    }
  }

  yield* bootstrapAccounts(transactions, options.bootstrap ?? {});
  const runner = yield* makeServiceRunner({ transactions, handlers }).pipe(
    Effect.mapError((error) => error.cause),
  );
  const app = new Routes(options.secureCookies ?? false, runner.wake, () =>
    clock.currentTimeMillisUnsafe(),
  );
  app.get("/api/v1/session/csrf", { requestsPerMinute: 60 }, (request) =>
    Effect.sync(() => ({ csrfToken: request.session.csrf() })),
  );
  registerAuthRoutes(app, transactions, options.loginIdentityProvider);
  registerAdminRoutes(app, transactions);
  registerAdminProblemRoutes(app, transactions);
  const modelRegistry = configureModelRegistry(
    { ...options.modelRegistry, serviceHandlerContracts: handlers },
    authorizedProcessVersionIds,
  );
  if (options.examples === true)
    yield* bootstrapDemoModels(transactions, modelRegistry).pipe(
      Effect.provide(NodeFileSystem.layer),
    );
  registerModelRoutes(app, transactions, modelRegistry);
  registerInstanceRoutes(app, transactions, modelRegistry);
  registerServiceTaskRoutes(app, transactions);
  registerWorklistRoutes(app, transactions);
  const routes = Layer.merge(app.layer, healthRoutes(transactions)).pipe(
    Layer.provide(NodeHttpServer.layerHttpServices),
  );
  let started = false;
  const listen = Effect.fn("Server.listen")(function* (address: {
    readonly host: string;
    readonly port: number;
  }) {
    if (started || scope.state._tag === "Closed")
      return yield* Effect.fail(
        new StartupConfigurationError("Server already started or closed"),
      );
    started = true;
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
    if (server.address._tag === "UnixPathAddress")
      return yield* Effect.fail(
        new StartupConfigurationError("Expected a TCP listener"),
      );
    const host = address.host.includes(":")
      ? `[${address.host}]`
      : address.host;
    return `http://${host}:${server.address.port}`;
  });
  return {
    listen: (address: Parameters<typeof listen>[0]) =>
      Scope.provide(listen(address), scope),
  };
});

export async function createServer(
  options: ServerOptions = {},
): Promise<Server> {
  const scope = Scope.makeUnsafe();
  const app = await Effect.runPromise(
    Scope.provide(makeServer(options), scope).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void,
      ),
    ),
  );

  let closing: Promise<void> | undefined;
  return {
    close: () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void))),
    async listen(address) {
      if (closing !== undefined)
        throw new StartupConfigurationError("Server already started or closed");
      return Effect.runPromise(app.listen(address));
    },
  };
}
