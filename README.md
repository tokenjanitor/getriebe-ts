# Getriebe TypeScript

This repository contains the TypeScript engine for Getriebe, my open-source
research testbed for formal verification of workflow software and business
processes.

Public APIs and persisted formats may change between releases. Getriebe makes
no compatibility guarantees.

The workspace includes BPMN control-flow checks and reproducible verification
artifacts for selected engine properties. The
[server guide](apps/server/README.md#service-dispatch-verification) describes
the proof of a dispatch property in a bounded model. The
[Petri guide](packages/petri/README.md#local-evidence) describes model trace
replay and verification of the token allocation helper.

The workspace keeps standalone libraries in `packages/` and
applications in `apps/`. The libraries cover Petri net firing, workflow execution,
process data, expressions, resources, persistence, and BPMN model checks.
The [Effect server](apps/server/README.md) composes them behind an HTTP API.
The Fastify and NestJS implementations are archived in
`apps/server-fastify` and `apps/server-nest`.

## Try the local server

Use Node.js 26.13.1 and pnpm 12.23.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

The demo starts on `http://127.0.0.1:3000` with SQLite, an administrator,
two sample users, and two deployed BPMN models. See the
[server guide](apps/server/README.md#demo-models) for capabilities, credentials,
and the order approval walkthrough. Only use the sample credentials locally.

`pnpm example:http` deploys the included BPMN model through the HTTP API,
then starts and approves an order using the demo accounts. Run it with the
demo server running. Set `GETRIEBE_EXAMPLE_URL` for another demo endpoint.

`pnpm example:engine` runs the embedded workflow and restores it from a
snapshot. `pnpm dev:worklist` starts the Worklist embedding lab against the
local demo server. The browser libraries and lab live under `client/`.

For the full Docker Compose walkthrough with Modeler and Getriebe Admin,
see the [Getriebe integration example](https://github.com/tokenjanitor/getriebe-integration-example).

## Call Activity example

Deploy [Call review](apps/server/examples/call-review.bpmn) and then
[Call request](apps/server/examples/call-request.bpmn) through
`POST /api/v1/deployments`. Start the request with `requestAmount` set to a
decimal string such as `"9500"`. The reviewer completes the called task with
`approved: true` or `approved: false`. The requester can then acknowledge
the result. Both tasks use the request's instance ID.

A Call Activity uses an explicit namespace-qualified `calledElement` and a
BPMN Import with the same namespace, BPMN Import Type and a nonempty Location.
Location is interchange metadata, for example `call-review.bpmn`. The server
resolves the expanded QName in its model registry. The called process declares
required ports in its `ioSpecification`; their XML IDs are the fields available
to the target's tasks. The Call Activity binds its corresponding required ports
to caller fields using direct Data Associations.

The server advertises `call-activity`. Preflight and deployment report
`invalid-called-element`, `missing-call-import`, `call-target-not-found`,
`call-target-not-startable` and `call-interface-mismatch` at the call as
applicable. Deployment pins the newest startable target before checking the
interface. Model version details expose `processInterface` for the target and
`callBindings` for the caller. Redeploying the caller creates a new version
and selects the target again. Existing bindings remain available after
the target is archived. A called task reports its target model version,
and the instance exposes a `callHistory` with start, return and withdrawal
events under the caller's public instance ID. Validation includes
`behaviorTargetVersionIds` and the check limits used to explore the bound chain.

## Sequential order review example

Run `pnpm example:sequential-order` with the workspace dependencies
installed. The command opens an isolated Effect server, deploys
[the order model](apps/server/examples/order-approval-with-sequential-reviews.bpmn)
and starts order `PO-17`. Open the printed Worklist URL and sign in as
`purchasing-1` or `purchasing-2`, using the username as the password.

Claim and open the current task. Accept `Pos-10`, reject `Pos-20`, and
accept `Pos-30`. Only the current position appears in the Worklist. A
different purchasing account can claim the next position. After the
last vote, sign in as `requester` to see the single `reviseOrder` task.
The process instance contains `reviewVotes: [true, false, true]`.

## BPMN Error example

Run `pnpm example:order-revision` with the workspace dependencies installed.
The script starts an Effect server on a free loopback port with an in-memory
SQLite database. It deploys
[the called review](apps/server/examples/review-round-with-order-revision.bpmn)
and [the caller](apps/server/examples/order-approval-with-order-revision.bpmn).
It runs an unchanged order, a regular rejection, and an order that changes
from revision 1 to revision 2 before the last vote.

The review reads the current revision before tallying. The caller catches
`REVIEW_BASIS_CHANGED` and opens **Resubmit order**. The script checks that
resubmission opens fresh review tasks with the updated amount and revision,
and that both calls use the same originally bound review version.

## Purchase order messages

Run `pnpm example:purchase-order-messages` to start a local Effect server
and run one confirmed order and one timeout. The ERP starts each instance
with a versioned message. A reviewer approves it through the Worklist API
and Getriebe sends the order to the simulated supplier. Check the printed
receipt, winner and follow-up task for each run.

For the browser Worklist walkthrough and the three deployable files, see
the [purchase order example](apps/server/examples/purchase-order/README.md).

## HTTP connector example

The stock reservation model in [the connector example](apps/server/examples/http-connector/)
runs a GET and a POST against a named inventory connection. Set
`GETRIEBE_HTTP_CONNECTIONS` from either supplied JSON profile on the Effect
server. Set `INVENTORY_DEMO_SECRET` to the same fake value for the server and
the inventory simulator, then run `pnpm example:http-connector test` or
`pnpm example:http-connector production` in the simulator terminal. Both
profiles deploy the same BPMN file.

Run `pnpm example:delivery-reservation` to start the same local inventory
simulator and a disposable Effect server. One order reserves the morning
slot. A second takes its modeled Error Boundary Event, opens **Choose
another delivery slot**, and reserves the afternoon slot in a new service
execution. The [BPMN and XSD bundle](apps/server/examples/delivery-reservation/)
can also be opened in the Modeler.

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

| Command                               | Runs                                                                                                      |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `pnpm build`                          | Build the active apps and libraries.                                                                      |
| `pnpm start`                          | Launch the built Effect server from the repository root.                                                  |
| `pnpm test`                           | Build the active workspace and run its tests once.                                                        |
| `pnpm test:watch`                     | Build once and run Vitest in watch mode. Rebuild linked libraries or the CLI after changing their source. |
| `pnpm --filter @getriebe/server test` | Build the server and its dependencies and run the server's own tests.                                     |
| `pnpm --filter @getriebe/petri test`  | Run one library's tests. Use the same pattern for the other libraries.                                    |
| `pnpm test:contract`                  | Build the server, then run the shared HTTP tests against its CLI.                                         |
| `pnpm test:postgres`                  | Run the active suite with PostgreSQL cases enabled. Requires a test database URL.                         |
| `pnpm typecheck`                      | Build the active packages and type-check authored TypeScript.                                             |
| `pnpm lint`                           | Check lint rules with Biome.                                                                              |
| `pnpm format`                         | Apply Biome formatting.                                                                                   |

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

Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable database and run
`pnpm test:postgres`. The fixtures create and remove isolated schemas and
require permission to terminate their own sessions. Tests for an unknown
commit outcome require a loopback database. See the
[persistence guide](packages/persistence/README.md#verify-locally) for a local
example.

Run the formalisations separately with
`pnpm --filter @getriebe/server verify:dispatch` or
`pnpm --filter @getriebe/petri verify:firing`, `verify:veil` or `verify:lemma`.
The [server guide](apps/server/README.md#service-dispatch-verification) and the
[Petri guide](packages/petri/README.md#local-evidence) describe their toolchains.

## npm packages

`@getriebe/workflow` and `@getriebe/petri` are the embedded execution
and Petri net entry points. For browser applications, `@getriebe/http-client`
wraps the server's session and worklist API, and `@getriebe/worklist` provides
the React component. The workflow package installs `process-values` and
`expressions` as dependencies. All six archives share one version.

Run `pnpm pack:release <version> <new-output-directory>` to build release
archives. Run the **Release npm packages** workflow to build and retain
the same archives in GitHub Actions for release approval.

### Development npm packages

The **Development npm packages** workflow packs `@getriebe/workflow` and its
runtime dependencies, `@getriebe/http-client`, and `@getriebe/worklist` at
the same development version. It records the run ID and attempt in the
version, such as `0.0.0-dev.42.1`.

To try the pack locally after installing from the lockfile:

```sh
output=$(mktemp -d)
pnpm pack:dev 0.0.0-dev.42.1 "$output/packages"
```

Run the workflow on `main` with `publish` enabled to publish the tarballs in
dependency order under the `dev` dist-tag. A pack-only run makes them
available as a workflow artifact. If publishing fails, re-run all jobs to
use a fresh development version.

For publishing, configure these GitHub Actions repository variables:

| Variable                    | Value                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GETRIEBE_NPM_DEV_REGISTRY` | URL of a standard npm repository, such as `https://LOCATION-npm.pkg.dev/PROJECT/REPOSITORY/`.                          |
| `GETRIEBE_NPM_WIF_PROVIDER` | Full Google Cloud Workload Identity Provider resource name, starting with `projects/PROJECT_NUMBER/locations/global/`. |
| `GETRIEBE_NPM_PUBLISHER`    | Email of the service account with Artifact Registry Writer on the npm repository.                                      |

Configure the [GitHub workload identity](https://github.com/google-github-actions/auth#workload-identity-federation-through-a-service-account)
to grant that account's Workload Identity User role to the intended GitHub
repository on `main`. To install the packages, configure the consumer's
`@getriebe:registry` for the same repository and authenticate with
[Artifact Registry npm credentials](https://docs.cloud.google.com/artifact-registry/docs/nodejs/authentication).
Install an exact version to reproduce an integration build.
