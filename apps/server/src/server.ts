import { createServer as createNodeServer } from "node:http";
import { dirname } from "node:path";
import { NodeFileSystem, NodeHttpServer } from "@effect/platform-node";
import { PersistenceError } from "@getriebe/persistence";
import { createJavaScriptEvaluator } from "@getriebe/workflow/node";
import { Clock, Context, Effect, FileSystem, Layer, Scope } from "effect";
import { HttpRouter, HttpServerError } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import {
  type BootstrapOptions,
  bootstrapAccounts,
  StartupConfigurationError,
} from "./auth/bootstrap.ts";
import { bootstrapDemoModels, demoServiceHandlers } from "./demo.ts";
import { adminHandlers } from "./http/admin.ts";
import { adminOperationsHandlers } from "./http/admin-operations.ts";
import { adminProblemHandlers } from "./http/admin-problems.ts";
import { getriebeApi } from "./http/api.ts";
import { browserGuard } from "./http/api-support.ts";
import { authHandlers, type LoginIdentityProvider } from "./http/auth.ts";
import { healthHandlers } from "./http/health.ts";
import { instanceHandlers } from "./http/instances.ts";
import { dispatchHandlers } from "./http/message-dispatches.ts";
import { messageHandlers } from "./http/messages.ts";
import {
  configureModelRegistry,
  type ModelRegistryOptions,
  modelHandlers,
} from "./http/models.ts";
import { HttpProblem, internalProblem, toProblem } from "./http/problems.ts";
import { serviceTaskHandlers } from "./http/service-tasks.ts";
import { makeBrowserTransport, problemResponse } from "./http/transport.ts";
import { worklistHandlers } from "./http/worklist.ts";
import { authorizedProcessVersionIds } from "./instances/access.ts";
import {
  configuredScriptEvaluators,
  ScriptTaskEvaluators,
} from "./instances/execution.ts";
import { makeTimerWorker } from "./instances/timer-worker.ts";
import {
  configureMessageAdapters,
  type MessageAdapter,
  MessageAdapters,
} from "./messages/adapter.ts";
import {
  type MessageSenderGrants,
  messagePermissions,
} from "./messages/inbox.ts";
import { makeMessageWorker } from "./messages/worker.ts";
import { openPostgres } from "./persistence/postgres.ts";
import { openSqlite } from "./persistence/sqlite.ts";
import {
  StorageUnavailable,
  type TransactionService,
  Transactions,
} from "./persistence/transactions.ts";
import {
  configureConnectors,
  type ServiceConnector,
} from "./services/connectors.ts";
import type { ServiceHandler } from "./services/handlers.ts";
import {
  createHttpConnector,
  type HttpConnectionOptions,
} from "./services/http-connector.ts";
import { makeServiceRunner } from "./services/runner.ts";

export type StorageOptions =
  | { readonly kind: "sqlite"; readonly path?: string }
  | { readonly kind: "postgres"; readonly connectionString?: string };

export interface ServerOptions {
  readonly storage?: StorageOptions;
  readonly examples?: boolean;
  readonly transactions?: TransactionService;
  readonly bootstrap?: BootstrapOptions;
  readonly secureCookies?: boolean;
  readonly loginIdentityProvider?: LoginIdentityProvider;
  readonly modelRegistry?: ModelRegistryOptions;
  readonly messageSenderGrants?: MessageSenderGrants;
  readonly messageAdapters?: readonly MessageAdapter[];
  readonly serviceConnectors?: readonly ServiceConnector[];
  readonly httpConnections?: readonly HttpConnectionOptions[];
  readonly serviceHandlers?: ReadonlyMap<string, ServiceHandler>;
  readonly javascriptScripts?: { readonly timeoutMs?: number };
}

export const defaultPostgresUrl =
  "postgresql://postgres:postgres@127.0.0.1:55432/getriebe";

const openStorage = Effect.fn("Server.openStorage")(function* (
  options: StorageOptions | undefined,
) {
  if (options?.kind === "postgres") {
    return yield* openPostgres({
      connectionString: options.connectionString ?? defaultPostgresUrl,
    });
  }

  const path = options?.path ?? "./getriebe.sqlite";
  if (path !== ":memory:" && path !== "") {
    const filesystem = yield* FileSystem.FileSystem;
    yield* filesystem.makeDirectory(dirname(path), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new StorageUnavailable({
            cause: new PersistenceError(
              "unavailable",
              "Could not create the SQLite data directory",
              { cause },
            ),
          }),
      ),
    );
  }
  return yield* openSqlite({ path });
});

export const makeServer = Effect.fn("Server.make")(function* (
  options: ServerOptions = {},
) {
  if (options.transactions !== undefined && options.storage !== undefined) {
    return yield* Effect.fail(
      new StartupConfigurationError(
        "Supply either a transaction service or storage settings",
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
  const provided = options.transactions;
  const resources = Layer.effect(
    Transactions,
    provided === undefined
      ? openStorage(options.storage).pipe(Effect.provide(NodeFileSystem.layer))
      : Effect.succeed(provided),
  );
  const services = yield* Layer.build(resources);
  const storageTransactions = Context.get(services, Transactions);

  const handlers = new Map(options.serviceHandlers);
  if (options.examples === true) {
    for (const [name, handler] of demoServiceHandlers) {
      if (!handlers.has(name)) handlers.set(name, handler);
    }
  }

  const connectors = yield* Effect.try({
    try: () =>
      configureConnectors([
        ...(options.httpConnections?.length
          ? [createHttpConnector(options.httpConnections)]
          : []),
        ...(options.serviceConnectors ?? []),
      ]),
    catch: (cause) =>
      cause instanceof StartupConfigurationError
        ? cause
        : new StartupConfigurationError(
            "Invalid Service Task connector configuration",
          ),
  });
  const javascriptEvaluator =
    options.javascriptScripts === undefined
      ? undefined
      : yield* Effect.try({
          try: () => createJavaScriptEvaluator(options.javascriptScripts),
          catch: (cause) =>
            new StartupConfigurationError(
              cause instanceof Error
                ? cause.message
                : "Invalid JavaScript Script Task configuration",
            ),
        });
  const supportsTimers = yield* storageTransactions.run((tx) =>
    Effect.succeed(tx.timers !== undefined),
  );
  const messageAdapters = configureMessageAdapters(options.messageAdapters);
  const modelRegistry = configureModelRegistry(
    { ...options.modelRegistry, serviceHandlerContracts: handlers },
    authorizedProcessVersionIds,
    supportsTimers,
    javascriptEvaluator,
    messageAdapters,
    connectors,
  );
  const scriptEvaluators = configuredScriptEvaluators(
    modelRegistry.availableCapabilities,
    modelRegistry.javascriptEvaluator,
  );
  const transactions: TransactionService = {
    run(work) {
      return storageTransactions.run((tx) =>
        work(tx).pipe(
          Effect.provideService(ScriptTaskEvaluators, scriptEvaluators),
          Effect.provideService(MessageAdapters, messageAdapters),
        ),
      );
    },
  };
  yield* bootstrapAccounts(transactions, options.bootstrap ?? {});
  const runner = yield* makeServiceRunner({
    transactions,
    handlers,
    connectors,
  });
  const timers = supportsTimers
    ? yield* makeTimerWorker(transactions, runner.wake)
    : undefined;
  if (modelRegistry.availableCapabilities.has("correlated-messages"))
    yield* makeMessageWorker(
      transactions,
      messageAdapters,
      runner.wake.pipe(Effect.andThen(timers?.wake ?? Effect.void)),
    );
  const browser = yield* makeBrowserTransport(
    options.secureCookies ?? false,
    runner.wake.pipe(Effect.andThen(timers?.wake ?? Effect.void)),
  );
  if (options.examples === true)
    yield* bootstrapDemoModels(transactions, modelRegistry).pipe(
      Effect.provide(NodeFileSystem.layer),
    );
  const handlersLayer = Layer.mergeAll(
    healthHandlers(transactions),
    authHandlers(transactions, browser, options.loginIdentityProvider),
    adminHandlers(transactions),
    adminProblemHandlers(transactions),
    adminOperationsHandlers(transactions),
    modelHandlers(transactions, modelRegistry),
    messageHandlers(
      transactions,
      messagePermissions(options.messageSenderGrants),
      modelRegistry.availableCapabilities,
    ),
    dispatchHandlers(transactions, messageAdapters),
    instanceHandlers(transactions, modelRegistry),
    serviceTaskHandlers(transactions),
    worklistHandlers(transactions),
  ).pipe(Layer.provide(browserGuard(browser)));
  const routes = HttpApiBuilder.layer(getriebeApi).pipe(
    Layer.provide(handlersLayer),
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
        Effect.catchDefect(() =>
          Effect.succeed(problemResponse(internalProblem())),
        ),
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
      Scope.provide(listen(address), scope).pipe(
        Effect.provideService(Clock.Clock, clock),
      ),
  };
});
