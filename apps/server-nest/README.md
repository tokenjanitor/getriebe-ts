# NestJS server

> Archived NestJS documentation. The commands below describe the original
> comparison setup. See the [maintained Effect server guide](../server/README.md).

This app implements the Getriebe MVP HTTP API at `/api/v1` with NestJS
controllers, a browser session guard and application providers for accounts,
model deployment, process execution, human work and service dispatch. It
uses the workspace BPMN, model checker, workflow, resource and process value
packages. It has its own entry point, routes and service composition.
Framework-independent server logic, such as record codecs and workflow
coordination, is carried over from the reference implementation.

Run from the workspace root with Node 26.13.1 and pnpm 12.23.0:

```sh
pnpm install --frozen-lockfile
pnpm build
GETRIEBE_PORT=3001 GETRIEBE_SQLITE_PATH=./.getriebe-nest/getriebe.sqlite \
  node apps/server-nest/dist/cli.js
```

Open `http://127.0.0.1:3001/api/v1/health/ready` to check readiness. The demo
bootstrap creates the same accounts and example workflows as the
[reference server](../server/README.md), whose CLI environment options and
HTTP contract also apply here. This app defaults to port 3001 and the
SQLite file `./.getriebe-nest/getriebe.sqlite`, so the two demo servers can run
side by side. Use `GETRIEBE_SQLITE_PATH=:memory:` for a disposable instance,
or set `GETRIEBE_STORAGE=postgres` and an explicit
`GETRIEBE_POSTGRES_URL` for a database reserved for this server. Port `0`
selects a free port, and the CLI prints the resulting URL. SIGTERM and
SIGINT trigger ordered shutdown.

## HTTP and identity

The app pins [NestJS NodeAdapter 12.6.3](https://www.npmjs.com/package/@nestjs/platform-node/v/12.6.3)
and runs on Node HTTP. Its transport checks limits and media types before
deserializing a request, validates JSON with
[Ajv 8.20.0](https://www.npmjs.com/package/ajv/v/8.20.0) without coercion or
default injection, and decodes BPMN as UTF-8. The Nest guard checks the
signed session cookie, origin and session-bound CSRF token before the
body is processed. An exception filter maps failures to Problem Details.
In Secure mode, only a loopback TLS terminator supplies forwarded host
and scheme. The terminator must set those headers to the external
origin. Signed sessions live in memory and expire eight hours after
login. A restart requires signing in again.

`createServer({ loginIdentityProvider })` can replace the local password
verifier. The provider authenticates credentials and returns an existing
account ID and session version. The app verifies those against the
current account before issuing a session. Each use case checks current
authorization in the same transaction as the protected operation.

## Storage and worker

The app uses the [workspace persistence adapters](../../packages/persistence/README.md).
SQLite uses `node:sqlite` with serialized transactions and PostgreSQL
uses `pg` at serializable isolation. One transaction commits task state,
workflow progression, process data and success audit when those changes
must agree. Known transaction conflicts and unconfirmed commits have
different Problem Details types. Unconfirmed commits are reconciled by
reading state.

We evaluated the Drizzle `node:sqlite` driver for this app. The stable
`0.45.4` package lacks that driver. The documented adapter is available in
[Drizzle 1.0.0-rc.6](https://www.npmjs.com/package/drizzle-orm/v/1.0.0-rc.6).
Its published `node-sqlite/session.js` commits after the transaction
callback returns, without awaiting it. Our repositories use async
callbacks on both backends, so that wrapper would end a SQLite
transaction at the first suspension. Using Drizzle would require a
separate transaction wrapper and fresh evidence for commit classification.
The existing adapters already await the business operation and distinguish
a rejected transaction from an unconfirmed commit. They use the current
versioned record schema and scan a namespace for list operations.
Relational indexes for those queries would be a separate storage change.

The worker claims an attempt in storage before calling an external handler
outside the transaction. It writes the result in a separate transaction
and checks the attempt and process data version. For a lost commit
acknowledgement, it reads the state to distinguish a committed result from
one that remains unsettled. At shutdown it gives active calls a bounded
grace period, then closes storage it owns. An unsettled attempt is visible
as unknown at restart and requires an explicit administrator retry. Use
one dispatcher per database. The supported recovery profile is ordered
restart with no guarantee of exactly-once external effects.

## Verification

```sh
pnpm check
GETRIEBE_TEST_SERVER_ENTRY="$PWD/apps/server-nest/dist/cli.js" \
  pnpm exec vitest run apps/server-test
pnpm exec vitest run apps/server-nest/test
```

Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable PostgreSQL database that
allows creating test schemas. Both suites then include PostgreSQL cases.
The [shared suite](../server-test/README.md) launches the built CLI and
checks its HTTP and process contract. App-level tests cover UTF-8 BPMN
round trips, an alternate identity provider, permission changes during a
write, rollback, unknown commit outcomes and service recovery.
