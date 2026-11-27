# Getriebe TypeScript

Getriebe is an experimental study of workflow execution and formal verification.
Its TypeScript workspace keeps standalone libraries in `packages/` and
applications in `apps/`. The libraries cover Petri net firing, workflow execution,
process data, expressions, resources, persistence, and BPMN model checks.
The [Effect server](apps/server/README.md) composes them behind an HTTP API.
The Fastify and NestJS implementations are archived in
`apps/server-fastify` and `apps/server-nest`.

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

The separate Getriebe UI workspace contains the administrative process-problem list.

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
runs the active Vitest suites once. The default build and checks cover the
Effect server and the shared HTTP contract suite. Test files run in parallel; each file runs its
tests sequentially. It resolves the workspace smoke test through the
same built exports a consumer would use.

The archived apps remain workspace packages for historical reproduction.
Build them explicitly with
`pnpm -r --filter @getriebe/server-fastify --filter @getriebe/server-nest build`.
Set `GETRIEBE_TEST_ARCHIVED_SERVERS=true` when invoking Vitest to include their
test suites.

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

Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable PostgreSQL database to
include the active adapter, server and HTTP contract tests. The fixtures
create and remove isolated schemas and require permission to terminate their
own sessions. See the
[persistence guide](packages/persistence/README.md#verify-locally)
for a local database example. Formal verification commands remain separate;
see the [Petri guide](packages/petri/README.md#local-evidence).
