# Getriebe TypeScript

Getriebe is an experimental study of workflow execution and formal verification.
Its TypeScript workspace keeps standalone libraries in `packages/` and
applications in `apps/`. The libraries cover Petri net firing, workflow execution,
process data, expressions, resources, persistence, and BPMN model checks.
The server composes them behind an HTTP API.

APIs and persisted formats may change as the study progresses.

## Try the local server

Use Node.js 26.13.1 and pnpm 12.23.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/server/dist/cli.js
```

The demo starts on `http://127.0.0.1:3000` with SQLite, an administrator,
two sample users, and two deployed BPMN models. See the
[server guide](apps/server/README.md#demo-models) for capabilities, credentials,
and the order approval walkthrough. Only use the sample credentials locally.

The [backoffice guide](apps/backoffice/README.md) explains how to run the
administrative process-problem list against this server.

## Develop locally

Use [Node.js](https://nodejs.org/) 26.13.1 and [pnpm](https://pnpm.io/) 12.23.0.
The repository pins the reference Node version in `.node-version` and the
package manager version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` checks formatting and lint rules with Biome, builds workspace
packages in dependency order, strictly type-checks authored TypeScript, and
runs the Vitest suites once. Test files run in parallel; each file runs its
tests sequentially. It resolves the workspace smoke test through the
same built exports a consumer would use.

Use `pnpm format` to apply formatting, `pnpm lint` for a lint-only pass, and
`pnpm build`, `pnpm typecheck` or `pnpm test` to run individual checks.
`typecheck` and `test` build the packages first so entry points resolve from
a fresh install.

Use explicit package dependencies with `workspace:*` and import their public
entry points. Vitest transforms test TypeScript; `tsc` separately checks the
tests and Vitest configuration. Use
type-only imports where appropriate and include the `.ts` extension for
relative TypeScript imports. The compiler rewrites those extensions in
emitted ES modules.

TypeScript checks project source strictly. External declaration files are
trusted (`skipLibCheck`). The pinned expression parser ships a declaration
for an unused helper without a parameter type.

### PostgreSQL test coverage

The PostgreSQL tests are skipped unless their URLs are supplied. For the full
suite, set `GETRIEBE_TEST_POSTGRES_URL`,
`GETRIEBE_TEST_PROCESS_START_POSTGRES_URL`, and
`GETRIEBE_TEST_TASK_DATA_POSTGRES_URL` to three separate disposable databases.
The server tests can leave committed records. The persistence contract creates
and removes schemas and requires permission to terminate its own sessions.
See the [persistence guide](packages/persistence/README.md#verify-locally)
for a local database example. Formal verification commands remain separate;
see the [Petri guide](packages/petri/README.md#local-evidence).
