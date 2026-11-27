# Effect application design

The HTTP handlers, application commands and service dispatcher compose Effect
programs. The comparison keeps the HTTP contract and on-disk database format.
The APIs below were checked against the v4 reference and the installed 4.1.6
source and declarations.

- [Context.Service](https://effect.website/docs/v4/requirements-management/services),
  [Layer](https://effect.website/docs/v4/requirements-management/layers) and
  [Effect.fn](https://effect.website/docs/v4/api/effect/Effect) express the
  command's transaction dependency, its construction over the chosen driver,
  and the names of the application operations in tracing.
- [Data.TaggedError](https://effect.website/docs/v4/api/effect/Data),
  [Cause](https://effect.website/docs/v4/api/effect/Cause) and
  [Exit](https://effect.website/docs/v4/api/effect/Exit) keep expected failures,
  defects and interruption distinct. The transport maps expected failures to
  the existing Problem Details responses.
- [Scope](https://effect.website/docs/v4/resource-management/scope),
  [FiberSet](https://effect.website/docs/v4/api/effect/FiberSet),
  [Queue](https://effect.website/docs/v4/api/effect/Queue) and
  [Clock](https://effect.website/docs/v4/api/effect/Clock) own the coordinator,
  track up to four jobs, coalesce wake signals and control shutdown timing.
- [HttpApiBuilder](https://effect.website/docs/v4/api/effect/http-api/HttpApiBuilder)
  and [HttpApiMiddleware](https://effect.website/docs/v4/api/effect/http-api/HttpApiMiddleware)
  declare readiness and browser-session contracts. The session API is
  exercised through the generated [HttpApiClient](https://effect.website/docs/v4/api/effect/http-api/HttpApiClient)
  and can generate an OpenAPI document.
- [SqliteClient](https://effect.website/docs/v4/api/sql-sqlite-node/SqliteClient)
  and [PgPool](https://effect.website/docs/v4/api/sql-pg/PgPool) provide
  scoped SQLite and PostgreSQL connections. The PostgreSQL adapter classifies
  `SqlError` values at the explicit commit step, where a lost connection has
  different semantics from a lost connection before commit.

## HTTP and application operations

Readiness and the four browser-session operations are declared with
`HttpApi`. The login endpoint uses `handleRaw` because the automatic parser
sends a plain 415 or a bare 413 in Effect 4.1.6. The handler reads a bounded
UTF-8 body and decodes it with [Schema](https://effect.website/docs/v4/api/effect/Schema),
so all input failures use the shared Problem Details representation.

Model preflight and deployment, model queries and lifecycle changes, instance
start and access, worklist actions, account and role management, and service task
queries and retry run on [HttpRouter](https://effect.website/docs/v4/api/effect/http/HttpRouter).
Handlers return [HttpServerResponse](https://effect.website/docs/v4/api/effect/http/HttpServerResponse).
Expected storage and domain failures map to Problem Details at the transport.
The browser middleware uses [Cookies](https://effect.website/docs/v4/api/effect/http/Cookies)
for session cookie transport and the scoped in-memory
[RateLimiter](https://effect.website/docs/v4/api/effect/persistence/RateLimiter)
for fixed-window quotas per socket peer. Getriebe checks the request origin
and CSRF token itself. For a trusted loopback proxy, the origin check accepts
the final forwarded host and protocol without requiring a forwarded client
address.

Authentication resolves a session to the current account where business
authorization is required, inside the operation's transaction. Password
hashing uses an Effect callback over Node's scrypt to keep persisted credentials
verifiable. Alternate identity providers
and model visibility extensions return Effects. Session state is process local
and transport timing reads the server's Effect clock.

The CLI reads its environment with [Config](https://effect.website/docs/v4/api/effect/Config).
The server uses [FileSystem](https://effect.website/docs/v4/api/effect/FileSystem)
for the SQLite directory and demo model files. [NodeRuntime](https://effect.website/docs/v4/platform/runtime)
owns the main fiber and interrupts it on a shutdown signal. Its scope releases
the listener, then the worker and storage. Embedders use `makeServer` inside
their Effect scope. There is a single production entry point for creating a
server.

## Task completion

The [command](../src/worklist/complete-task.ts) has one public operation. It
takes a task identifier, a session identity, and a decoded request. It reads the
current account and verifies assignment inside the transaction, applies the
workflow transition, and saves process data, task result and audit together.
The HTTP route formats the committed result. It never uses the session as a
substitute for current account authorization.

A stale data version is a value returned by the command. Its conflict audit has
to commit before the HTTP 409 is sent. The same arrangement applies to a
recipient-resolution problem that records a durable diagnostic. In contrast,
invalid result data and a superseded attempt fail the Effect and roll back.
`Effect.retry` allows one replay after a known storage conflict. `CommitUnknown`
is excluded from that policy.

## Native storage

The [transaction service](../src/persistence/transactions.ts) runs the
transaction body in the caller's Effect context. It waits for admitted work
during scope shutdown. A typed failure or defect rolls back and retains its
original cause. New operations are rejected after the store starts closing.
The body must finish all record I/O before returning. External calls take
place outside the transaction.

[SQLite](../src/persistence/sqlite.ts) uses `SqliteClient.withTransaction`
for serial connection access in both file and in-memory modes. Known SQLite
commit failures such as a busy database or a deferred constraint violation
leave the write unapplied. Other errors from the commit step are classified
conservatively because the driver's public API cannot show whether the
transaction was still active.

[PostgreSQL](../src/persistence/postgres.ts) uses a connection reserved from
`PgPool` and issues an explicit `BEGIN ISOLATION LEVEL SERIALIZABLE`
and `COMMIT`. A server-confirmed abort is distinct from a lost commit
acknowledgement. The public transaction helper does not expose the commit
phase as a typed failure. The storage compatibility suite reopens the
same record format using both server variants. Both keep the shared schema
version check.

## Service dispatch

The [worker](../src/services/runner.ts) separates claiming in a DB transaction,
invoking external code, and settling the result in a second DB transaction.
On shutdown it stops claiming and gives already launched calls a grace period.
It then interrupts outstanding invocation fibers, waits for admitted database
writes to settle and reconciles any remaining running attempts. Pending work
remains available when the process restarts. An unsettled external attempt
requires explicit retry. [TestClock](https://effect.website/docs/v4/testing/testclock)
checks the exact grace boundary without waiting for wall time. The integration
tests also hold a real transaction open to verify that shutdown drains it.

Extension code can use `defineEffectServiceHandler` for an Effect-valued
handler or `defineServiceHandler` for a synchronous function. An Effect
integration with an abortable external API can propagate interruption. The
worker discards results that arrive after interruption. A cancellation signal
does not establish whether an external operation took effect.

Pure engine, BPMN and process-data functions remain framework independent.
