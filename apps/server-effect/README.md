# Getriebe Effect server

This standalone app implements the Getriebe MVP HTTP and CLI contracts. It uses
Effect v4 for HTTP routing, request decoding, dependency layers, scoped resources,
and typed HTTP failures. User-task operations, model management, and service
dispatch use the same workflow engine packages as the other server apps.
The application maintains its own HTTP routes, session store, and host lifecycle.
The [Effect application design](docs/effect-design.md) describes the typed
application commands, transaction adapter, scoped service dispatcher, and CLI.

## Run locally

From the workspace root, build and start the server with Node 26 and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm build
GETRIEBE_PORT=3002 GETRIEBE_SQLITE_PATH=./.getriebe-effect/getriebe.sqlite \
  node apps/server-effect/dist/cli.js
```

The listener is loopback by default and the CLI enables demo mode unless
configured otherwise. Its default SQLite file is
`.getriebe-effect/getriebe.sqlite` relative to the launch directory. Use
`GETRIEBE_SQLITE_PATH=:memory:` to keep the store in memory. PostgreSQL uses
`GETRIEBE_STORAGE=postgres` and `GETRIEBE_POSTGRES_URL`; create a separate
database for this app. If no URL is set, the CLI uses database
`getriebe_effect` at `127.0.0.1:55432`. The remaining environment variables follow the
[server configuration](../server/README.md).

## Decisions

- Effect `NodeHttpServer` serves one `HttpApi` contract for all 46
  operations under `/api/v1`. Endpoints declare request bodies, path and
  query parameters, success responses, and Problem Details errors. Mutations
  that use `handleRaw` keep Getriebe's bounded UTF-8 parser and exact
  Problem Details for invalid bodies. This also preserves the original XML
  submitted to the BPMN routes.
- The transport translates typed request, authorization and persistence failures
  into the shared Problem Details contract. The browser contract uses signed
  random session IDs with server-side expiry, CSRF tokens, origin checks, and rate
  limits via Effect `Cookies` and the in-memory `RateLimiter` store.
  An optional login identity provider can resolve credentials to an
  existing account. Use cases still check the current account and its rights
  in the same transaction as the operation.
- Storage and the service worker use Effect layers scoped to the server. The
  worker holds no storage transaction while an external handler runs. The
  listener stops before the worker and storage are released. Once an HTTP
  operation enters its handler, shutdown lets its transaction settle. Effect
  HTTP APIs are marked unstable and their versions are pinned.
- Each repository operation returns an Effect over a transaction record
  interface. The app uses the official `@effect/sql-sqlite-node` and
  `@effect/sql-pg` adapters. The transaction service preserves the common
  storage format and distinguishes known aborts from unknown commit outcomes.
  PostgreSQL uses the standard TLS handshake and applies `PGSSLMODE` when
  the URL supplies no TLS settings. An explicit URL TLS setting takes
  precedence. Repeated TLS parameters and `sslnegotiation=direct` are
  rejected. The server reads `PGPASSWORD` when the URL omits the password.
  See the [storage design](docs/effect-design.md#native-storage).
- The storage service uses the common record schema and its schema version
  check. Filtering and pagination follow the reference storage interface and
  run over namespace records. Sessions and rate limits are process local.
  Rate limits are keyed by the socket peer, so clients sharing a reverse proxy
  share its quota. After an orderly restart, authenticate again to access
  persisted state.

## HTTP contract

The app exports `getriebeApi` for `HttpApiClient.make` and
`getriebeOpenApi()` for an OpenAPI 3.1 document. The document describes the
session cookie and CSRF header, including the anonymous CSRF handshake and
cookie rotation on login. In browsers, Fetch manages the same-origin session
cookie and hides `Set-Cookie` from application code. In Node.js, configure the
client with a cookie jar. With `HttpApiClient.make`, use `transformClient` to
add `X-CSRF-Token` to writes. Read the token from the session handshake and
refresh it after login, when the session rotates. OpenAPI is available through
the package export.

## Verify

```sh
pnpm build
GETRIEBE_TEST_SERVER_ENTRY="$PWD/apps/server-effect/dist/cli.js" \
  pnpm exec vitest run apps/server-test
pnpm exec vitest run apps/server-effect/test
pnpm check
```

Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable database to run the shared
contract and variant cases for PostgreSQL. The variant tests cover rollback,
unknown commit outcomes without a retry, alternate login identity, signed
sessions, readiness failure and recovery, worker shutdown, and reopening
the same database with both server variants.
