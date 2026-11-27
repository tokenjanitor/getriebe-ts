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

- Effect `HttpRouter` matches routes and `NodeHttpServer` serves them. Readiness
  uses an `HttpApi` contract with typed 200 and 503 responses. The browser and
  workflow routes use the router directly for their shared CSRF checks and
  Problem Details responses. In Effect 4.1.6, the automatic payload decoder
  returns its own 415 and 413 responses before the handler. This binding keeps
  control of those responses, rejects excess JSON properties without coercion,
  and preserves original BPMN XML from bounded UTF-8 input.
- The transport translates typed request, authorization and persistence failures
  into the shared Problem Details contract. The browser contract uses signed
  random session IDs with server-side expiry, CSRF tokens, origin checks, and rate
  limits. An optional login identity provider can resolve credentials to an
  existing account. Use cases still check the current account and its rights
  in the same transaction as the operation.
- Storage and the service worker use Effect layers scoped to the server. The
  worker holds no storage transaction while an external handler runs. The
  listener stops before the worker and storage are released. Once an HTTP
  operation enters its handler, shutdown lets its transaction settle. Effect
  HTTP APIs are marked unstable and their versions are pinned.
- The scoped storage service uses the shared `node:sqlite` and `pg` adapters.
  The native [Effect SQL client](https://effect.website/docs/v4/api/effect/sql/SqlClient)
  masks interruption during transaction control. Its
  [Node SQLite adapter](https://effect.website/docs/v4/api/sql-sqlite-node/SqliteClient)
  serializes transactions with `BEGIN IMMEDIATE` on a writable connection. The
  PostgreSQL adapter can use serializable transactions and checks whether
  `COMMIT` returned `ROLLBACK`, but a native-driver connection failure is a
  query error even when raised during `COMMIT`. Using it here would require a
  separate boundary to classify uncertain commit outcomes and prove that they
  cannot trigger retries. The shared adapters already report that outcome
  separately from known conflicts and have tests on both databases.
- OpenAPI generation for the full REST surface is outside this variant.
  The storage service uses the common record schema and its schema version
  check. Filtering and pagination follow the reference storage interface and
  run over namespace records. Sessions and rate limits are process local.
  Rate limits are keyed by the socket peer, so clients sharing a reverse proxy
  share its quota. After an orderly restart, authenticate again to access
  persisted state.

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
sessions, readiness failure and recovery, and worker shutdown.
