# Getriebe TypeScript

Getriebe is an experimental study of workflow execution and formal verification.
Its TypeScript workspace keeps standalone libraries in `packages/` and
applications in `apps/`. The Petri net library and server have separate ESM
entry points. In this first workspace revision those entry points establish the
build and package layout.

APIs and persisted formats may change as the study progresses.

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
runs the Node test runner. It resolves the workspace smoke test through the
same built exports a consumer would use.

Use `pnpm format` to apply formatting, `pnpm lint` for a lint-only pass, and
`pnpm build`, `pnpm typecheck` or `pnpm test` to run individual checks.
`typecheck` and `test` build the packages first so entry points resolve from
a fresh install.

Use explicit package dependencies with `workspace:*` and import their public
entry points. Node runs tests with native TypeScript type stripping. Use
type-only imports where appropriate and include the `.ts` extension for
relative TypeScript imports. The compiler rewrites those extensions in
emitted ES modules.

TypeScript checks project source strictly. External declaration files are
trusted (`skipLibCheck`). The pinned expression parser ships a declaration
for an unused helper without a parameter type.
