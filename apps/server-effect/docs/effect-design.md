# Effect application design

The HTTP handlers, application commands and service dispatcher compose Effect
programs. The comparison keeps the same HTTP contract, state schema, and
database adapters.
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
  can declare payloads, errors and middleware dependencies. The automatic
  parser sends its own media-type and size errors, and raw handlers opt out
  of payload decoding. The completion route uses [Schema](https://effect.website/docs/v4/api/effect/Schema)
  and an Effect handler in the shared transport, which preserves the existing
  body limits, CSRF and origin checks, and errors.
- [SqlClient](https://effect.website/docs/v4/api/effect/sql/SqlClient) and
  [SqlError](https://effect.website/docs/v4/api/effect/sql/SqlError) provide
  scoped connections, transaction context, and typed SQL reasons. A new driver
  integration would need to establish commit-phase classification and the same
  behavior on both databases. The current adapters already distinguish a known
  abort from an unknown commit outcome.

## HTTP and application operations

Model preflight and deployment, model queries and lifecycle changes, instance
start and access, worklist actions, account and role management, and service task
queries and retry compose Effect handlers. The router accepts only Effect
handlers. Expected storage and domain failures map to Problem Details at that
edge. Existing repository operations are lifted individually before they are
composed and continue to use the shared storage transaction.

Authentication resolves a session to the current account where business
authorization is required, inside the operation's transaction. Password
hashing uses an Effect callback over Node's scrypt. Alternate Promise-based
identity providers are adapted at the provider boundary. Session state is
process local and transport timing reads the server's Effect clock.

The CLI reads its environment with [Config](https://effect.website/docs/v4/api/effect/Config).
The server uses [FileSystem](https://effect.website/docs/v4/api/effect/FileSystem)
for the SQLite directory and demo model files. [NodeRuntime](https://effect.website/docs/v4/platform/runtime)
owns the main fiber and interrupts it on a shutdown signal. Its scope releases
the listener, then the worker and storage. The Promise-based `createServer`
entry point remains available for embeddings and integrates at the same scope.

## Task completion

The [command](../src/worklist/complete-task.ts) has one public operation. It
takes a task identifier, a session identity, and a decoded request. It reads the
current account and verifies assignment inside the transaction, applies the
workflow transition, and saves process data, task result and audit together.
The HTTP route formats the committed result. It never uses the session as a
substitute for current account authorization.

The [transaction service](../src/persistence/transactions.ts) crosses the
existing Promise callback only at the adapter. It runs the callback Effect with
its supplied Context and gets an `Exit`. A failed Exit rejects the driver
callback to force rollback, then the service re-emits the original `Cause` if
rollback succeeds. The outer Effect waits for the driver to finish even if
interrupted. The callback must finish all local writes before returning and
must not perform external service calls. The shared record interfaces are
still Promise-based and are lifted at the repository calls.

A stale data version is a value returned by the command. Its conflict audit has
to commit before the HTTP 409 is sent. The same arrangement applies to a
recipient-resolution problem that records a durable diagnostic. In contrast,
invalid result data and a superseded attempt fail the Effect and roll back.
`Effect.retry` allows one replay after a known storage conflict. `CommitUnknown`
is excluded from that policy.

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

Extension code can use `defineEffectServiceHandler` for an Effect-valued handler
or `defineServiceHandler` for a synchronous or Promise callback. The latter
receives an `AbortSignal`. It stops underlying work only if the implementation
cooperates. The worker discards late results regardless. A cancellation signal
does not establish whether a remote operation took effect.

The shared record APIs still use Promises, and pure engine, BPMN and
process-data functions remain framework independent.
