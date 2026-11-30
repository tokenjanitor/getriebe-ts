import { Config, Effect, Option, Redacted, Schema } from "effect";
import { StartupConfigurationError } from "./auth/bootstrap.ts";
import type { MessageSenderGrants } from "./messages/inbox.ts";
import { MessageIdentity } from "./messages/receipts.ts";
import type { StorageOptions } from "./server.ts";
import type { HttpConnectionOptions } from "./services/http-connector.ts";

function text(name: string, fallback: string) {
  return Config.String(name).pipe(Config.withDefault(fallback));
}

function flag(name: string, fallback: boolean) {
  return text(name, String(fallback)).pipe(
    Effect.flatMap((value) => {
      switch (value) {
        case "true":
          return Effect.succeed(true);
        case "false":
          return Effect.succeed(false);
        default:
          return Effect.fail(
            new StartupConfigurationError(`${name} must be true or false`),
          );
      }
    }),
  );
}

const storage = Effect.gen(function* () {
  switch (yield* text("GETRIEBE_STORAGE", "sqlite")) {
    case "sqlite": {
      const path = yield* Config.String("GETRIEBE_SQLITE_PATH").pipe(
        Config.option,
      );
      return Option.match(path, {
        onNone: () => ({ kind: "sqlite" }) as const,
        onSome: (path) => ({ kind: "sqlite", path }) as const,
      }) satisfies StorageOptions;
    }
    case "postgres": {
      const url = yield* Config.Redacted("GETRIEBE_POSTGRES_URL").pipe(
        Config.option,
      );
      return Option.match(url, {
        onNone: () => ({ kind: "postgres" }) as const,
        onSome: (url) =>
          ({
            kind: "postgres",
            connectionString: Redacted.value(url),
          }) as const,
      }) satisfies StorageOptions;
    }
    default:
      return yield* Effect.fail(
        new StartupConfigurationError(
          "GETRIEBE_STORAGE must be sqlite or postgres",
        ),
      );
  }
});

const senderGrantConfig = Schema.Array(
  Schema.Struct({
    accountId: Schema.String.check(Schema.isUUID()),
    messages: Schema.Array(MessageIdentity),
  }),
);

const senderGrants = Effect.gen(function* () {
  const name = "GETRIEBE_MESSAGE_SENDER_GRANTS";
  const raw = yield* text(name, "[]");
  const grants = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(senderGrantConfig),
  )(raw).pipe(
    Effect.mapError(
      () =>
        new StartupConfigurationError(
          `${name} must contain account IDs and their allowed message types`,
        ),
    ),
  );
  const byAccount: MessageSenderGrants = new Map(
    grants.map(({ accountId, messages }) => [accountId, messages]),
  );
  if (byAccount.size !== grants.length)
    return yield* Effect.fail(
      new StartupConfigurationError(`${name} cannot repeat an account ID`),
    );
  return byAccount;
});

const httpConnectionConfig = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    baseUrl: Schema.String,
    auth: Schema.optionalKey(
      Schema.Struct({
        header: Schema.String,
        secretEnv: Schema.String.check(
          Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u),
        ),
        format: Schema.optionalKey(Schema.Literals(["raw", "bearer"])),
      }),
    ),
  }),
);

const httpConnections = Effect.gen(function* () {
  const name = "GETRIEBE_HTTP_CONNECTIONS";
  const raw = yield* text(name, "[]");
  const connections = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(httpConnectionConfig),
  )(raw).pipe(
    Effect.mapError(
      () =>
        new StartupConfigurationError(
          `${name} must contain named base URLs and optional authentication references`,
        ),
    ),
  );
  return yield* Effect.forEach(connections, ({ name, baseUrl, auth }) =>
    auth === undefined
      ? Effect.succeed({ name, baseUrl } satisfies HttpConnectionOptions)
      : Config.Redacted(auth.secretEnv).pipe(
          Effect.mapError(
            () =>
              new StartupConfigurationError(
                "An HTTP connector authentication secret is unavailable",
              ),
          ),
          Effect.map(
            (value): HttpConnectionOptions => ({
              name,
              baseUrl,
              auth: {
                header: auth.header,
                value,
                ...(auth.format === undefined ? {} : { format: auth.format }),
              },
            }),
          ),
        ),
  );
});

const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);

export const loadServerConfiguration = Effect.gen(function* () {
  const host = yield* text("GETRIEBE_HOST", "127.0.0.1");
  const demo = yield* flag("GETRIEBE_DEMO", true);
  const secureCookies = yield* flag("GETRIEBE_SECURE_COOKIES", false);
  if (!loopbackHosts.has(host) && (demo || !secureCookies))
    return yield* Effect.fail(
      new StartupConfigurationError(
        "A non-loopback listener requires demo mode off and Secure session cookies",
      ),
    );

  const port = yield* text("GETRIEBE_PORT", "3000");
  if (!/^\d+$/.test(port) || Number(port) > 65_535)
    return yield* Effect.fail(
      new StartupConfigurationError("GETRIEBE_PORT must be a TCP port number"),
    );

  const javascriptScripts = (yield* flag(
    "GETRIEBE_JAVASCRIPT_SCRIPT_TASKS",
    false,
  ))
    ? {
        timeoutMs: Number(
          yield* text("GETRIEBE_JAVASCRIPT_SCRIPT_TIMEOUT_MS", "100"),
        ),
      }
    : undefined;
  const username = yield* text("GETRIEBE_ADMIN_USERNAME", "admin");
  const password = yield* Config.Redacted("GETRIEBE_ADMIN_PASSWORD").pipe(
    Config.option,
  );
  const messageSenderGrants = yield* senderGrants;
  const connectorConnections = yield* httpConnections;
  return {
    address: { host, port: Number(port) },
    options: {
      bootstrap: Option.match(password, {
        onNone: () => ({ demo }),
        onSome: (password) => ({
          demo,
          administrator: { username, password: Redacted.value(password) },
        }),
      }),
      storage: yield* storage,
      examples: yield* flag("GETRIEBE_EXAMPLES", demo),
      secureCookies,
      ...(connectorConnections.length === 0
        ? {}
        : { httpConnections: connectorConnections }),
      ...(messageSenderGrants.size === 0 ? {} : { messageSenderGrants }),
      ...(javascriptScripts === undefined ? {} : { javascriptScripts }),
    },
  };
});
