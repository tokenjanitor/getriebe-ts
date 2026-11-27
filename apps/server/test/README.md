# Server tests

Run from the repository root after installing with `pnpm install --frozen-lockfile`.

```sh
pnpm build
pnpm exec vitest run apps/server/test packages/persistence/test
```

`pnpm check` also checks formatting, strict TypeScript and all workspace tests.
The CLI tests launch the built server on an ephemeral loopback port.

## Suites

| Files                                                                                                                                            | Coverage                                                                                                                                                                    | Test boundary                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [HTTP](http.test.ts), [browser contract](browser-contract.test.ts)                                                                               | Login, cookie rotation, logout, expiry, CSRF and origin, request validation and limits, password changes and reset, disabled accounts and alternative identity provider     | HTTP; clock and identity adapter fixtures in selected cases                       |
| [Models](models.test.ts), [instances](instances.test.ts), [worklist contract](worklist-contract.test.ts)                                         | Deployment and validation, capability and visibility rules, versions and archive, starts, competing deploys and claims, concurrent role removal and historical access       | HTTP; the older files also use Fastify injection and selected repository fixtures |
| [Worklist](worklist.test.ts), [task data](task-data.test.ts), [personal assignment](personal-assignment.test.ts), [audit](audit.test.ts)         | Claim, release, completion, attempt isolation and data conflicts, role pools and individual recipients, stable cursor order, audit and historical references                | Fastify injection and selected storage assertions                                 |
| [Service tasks](service-tasks.test.ts)                                                                                                           | Registration, handler outputs and errors, stale results, retry, pending and unknown attempts, late outcomes and orderly restart                                             | HTTP through Fastify injection with controlled service handlers                   |
| [Demo](demo.test.ts), [runtime contract](runtime-contract.test.ts)                                                                               | Order approval, revision and withdrawal, continuation after SIGTERM, parallel human/service branches, initial admin, startup errors, in-memory storage and runtime problems | Real HTTP and CLI processes                                                       |
| [Transaction contract](transaction-contract.test.ts)                                                                                             | Rollback after a write, unknown commit outcomes, atomic task/data/workflow/audit and absence of automatic retry                                                             | Observations through HTTP with faults at the persistence boundary                 |
| [Admin](admin.test.ts), [admin problems](admin-problems.test.ts), [assignment issues](assignment-issues.test.ts), [recipient](recipient.test.ts) | User and role administration, last administrator, reference checks, problem paging and redaction, issue lifecycles and recipient resolution                                 | Fastify injection, repository fixtures and domain integration                     |

The shared assertions for other server implementations are at the HTTP boundary.
A runner supplies the server origin and setup. The black-box cases use the same
REST paths, BPMN fixtures and expected responses. Fault, identity and service
fixtures require a corresponding test adapter in each implementation. Tests
that import Fastify, a concrete repository or its codec exercise this specific
implementation.

The lost-acknowledgement scenarios simulate both reported outcomes at the
persistence boundary after a real commit or rollback. The separate [adapter
contract](../../../packages/persistence/test/contract.test.ts) exercises a real
PostgreSQL disconnect during commit, rollback, schema checks and reopening.
These tests cover observed behavior under the selected configurations.

## PostgreSQL

Set these URLs to disposable PostgreSQL test databases. Use separate databases
for the legacy cases that keep their fixtures. Run the command above with the
variables set. Without them, the corresponding tests are reported as skipped.

| Environment variable                             | Coverage                                                                                 |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `GETRIEBE_TEST_POSTGRES_URL`                     | Adapter contract and the new dual-backend suites, each with an isolated temporary schema |
| `GETRIEBE_TEST_TASK_DATA_POSTGRES_URL`           | Stale task data and explicit retry                                                       |
| `GETRIEBE_TEST_PROCESS_START_POSTGRES_URL`       | Start versus archival                                                                    |
| `GETRIEBE_TEST_PERSONAL_ASSIGNMENT_POSTGRES_URL` | Personal assignment transition failures                                                  |
| `GETRIEBE_TEST_PERSONAL_RACE_POSTGRES_URL`       | Competing personal completions                                                           |
| `GETRIEBE_TEST_ADMIN_PROBLEMS_POSTGRES_URL`      | Admin problem overview                                                                   |

Backend settings and endpoint behavior are documented in the
[server README](../README.md). The current store initializes and validates a
single schema version. A future adapter with schema upgrades should add an
upgrade test that opens a previous-version database containing data.
