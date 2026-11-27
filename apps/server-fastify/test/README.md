# Server tests

> Archived Fastify documentation. The commands below describe the original
> comparison setup. See the [maintained Effect server guide](../../server/README.md).

Run from the repository root after installing with `pnpm install --frozen-lockfile`.

```sh
pnpm build
pnpm exec vitest run apps/server/test packages/persistence/test
```

`pnpm check` also checks formatting, strict TypeScript and all workspace tests.
Run the [shared server black-box suite](../../server-test/README.md) separately.

## Tests with implementation-specific setup

These tests live directly under `test/`. Cases that use only HTTP requests
and responses through Fastify injection can contribute the same assertions to
a shared suite when run through its process and HTTP client. Cases that
inject a store, a handler, an identity provider or a clock need an equivalent
test adapter. Direct repository and storage assertions exercise this
implementation.

| File or case                                                                                                       | Test boundary                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [HTTP internals](http.test.ts)                                                                                     | Stored administrator and password hash, profile after direct account update and storage loss, server factory startup error, session lifetime with a fake clock |
| [Alternate identity](browser-contract.test.ts)                                                                     | Real HTTP with an injected login identity provider backed by an existing account fixture                                                                       |
| [Transaction contract](transaction-contract.test.ts)                                                               | HTTP after a fault injected at the persistence boundary, including rollback and unknown commit outcomes                                                        |
| [Service tasks](service-tasks.test.ts)                                                                             | Fastify injection and controlled service handlers for binding, errors, stale results, retry and recovery                                                       |
| [Instances](instances.test.ts), [task data](task-data.test.ts), [personal assignment](personal-assignment.test.ts) | Fastify injection for version-bound starts, archival races, data conflicts, attempt isolation and personal recipients                                          |
| [Models](models.test.ts)                                                                                           | Fastify injection for validation and access. The concurrent deployment and restart case also checks internal version selection.                                |
| [Audit](audit.test.ts)                                                                                             | Fastify injection for actor and role history. Cursor tie-breaks use a fake clock.                                                                              |
| [Worklist](worklist.test.ts), [admin](admin.test.ts)                                                               | Fastify injection for tasks, users and roles. Selected cases inspect task records or seed historical references.                                               |
| [Admin problems](admin-problems.test.ts)                                                                           | Fastify injection with stored problem fixtures for paging and redaction                                                                                        |
| [Assignment issues](assignment-issues.test.ts), [recipient](recipient.test.ts)                                     | Direct domain and repository integration                                                                                                                       |

The lost-acknowledgement cases simulate the reported outcome after a real
commit or rollback. The [persistence adapter contract](../../../packages/persistence/test/contract.test.ts)
also exercises a real PostgreSQL disconnect during commit, schema checks and
reopening. Those checks are separate from the shared server API contract.

## PostgreSQL

Set these URLs to disposable PostgreSQL test databases. The primary URL
supplies isolated temporary schemas. Use separate databases for the older
cases that keep their fixtures. PostgreSQL cases are reported as skipped when
their URL is absent.

| Environment variable                             | Coverage                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `GETRIEBE_TEST_POSTGRES_URL`                     | PostgreSQL black-box cases, new server integration cases and the persistence adapter contract |
| `GETRIEBE_TEST_TASK_DATA_POSTGRES_URL`           | Stale task data and explicit retry                                                            |
| `GETRIEBE_TEST_PROCESS_START_POSTGRES_URL`       | Start versus archival                                                                         |
| `GETRIEBE_TEST_PERSONAL_ASSIGNMENT_POSTGRES_URL` | Personal assignment transition failures                                                       |
| `GETRIEBE_TEST_PERSONAL_RACE_POSTGRES_URL`       | Competing personal completions                                                                |
| `GETRIEBE_TEST_ADMIN_PROBLEMS_POSTGRES_URL`      | Admin problem overview                                                                        |

The current store initializes and validates a single schema version. A future
adapter with schema upgrades should add an upgrade test that opens a previous
version database containing data.
