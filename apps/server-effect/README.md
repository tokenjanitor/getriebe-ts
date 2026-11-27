# Getriebe Effect server

This standalone app implements the Getriebe MVP HTTP and CLI contracts. It uses
Effect v4 for HTTP routing, request decoding, dependency layers, scoped resources,
and typed HTTP failures. User-task operations, model management, and service
dispatch use the same workflow engine packages as the other server apps.
The application maintains its own HTTP routes, session store, and host lifecycle.

## Run locally

From the workspace root, build and start the server with Node 26 and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm build
GETRIEBE_PORT=3002 pnpm --filter @getriebe/server-effect start
```

The listener is loopback by default and the CLI enables demo mode unless
configured otherwise. Its default SQLite file is
`.getriebe-effect/getriebe.sqlite` relative to the launch directory. Use
`GETRIEBE_SQLITE_PATH=:memory:` to keep the store in memory. PostgreSQL uses
`GETRIEBE_STORAGE=postgres` and `GETRIEBE_POSTGRES_URL`; create a separate
database for this app. The remaining environment variables follow the
[server configuration](../server/README.md).

## Decisions

- Effect `HttpRouter` owns route matching and `NodeHttpServer` owns network
  serving. Effect Schema decoders reject extra properties and distinguish
  JSON values from strings without coercion. XML routes read bounded UTF-8 byte
  payloads and preserve original documents.
- The transport translates typed request, authorization and persistence failures
  into the shared Problem Details contract. The browser contract uses random
  session IDs with server-side expiry, CSRF tokens, origin checks, and rate
  limits. An optional login identity provider can resolve credentials to an
  existing account. Use cases still check the current account and its rights
  in the same transaction as the operation.
- Storage and the service worker use Effect layers scoped to the server. The
  worker holds no storage transaction while an external handler runs. The
  listener stops before the worker and storage are released. Effect HTTP APIs
  are marked unstable and their versions are pinned.
- SQLite and PostgreSQL use the shared storage adapters. This preserves verified
  transaction semantics, especially the distinction between a known conflict
  and a lost commit acknowledgement. The Effect SQL client remains a separate
  candidate. Adopting it would require demonstrating the same error
  classification and resource guarantees in both dialects.
- The REST surface preserves existing raw XML and response contracts using the
  lower-level router. This app does not generate an OpenAPI description from
  its route registration. Session state and the request rate limits are scoped
  to one running process. PostgreSQL persistence survives an orderly restart,
  while a browser session must be established again.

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
unknown commit outcomes, alternative login identity, and worker shutdown with
an in-flight external handler.
