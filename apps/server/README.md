# Getriebe server

The Getriebe server runs the workflow engine behind the MVP HTTP API. It uses
Effect for routing, typed failures, configuration and scoped resources. See
the [server design](docs/effect-design.md) for its architecture.

Build and run the local server from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

The defaults are `http://127.0.0.1:3000` and SQLite at `./getriebe.sqlite`
relative to the process working directory. Set `GETRIEBE_SQLITE_PATH=:memory:`
for an in-memory installation. If you used the earlier standalone Effect app,
set `GETRIEBE_SQLITE_PATH=./.getriebe-effect/getriebe.sqlite` to reopen its
default store, or set `GETRIEBE_POSTGRES_URL` to its PostgreSQL database.
The server creates the SQLite parent
directory, opens the chosen store, checks its schema, and bootstraps identity
before listening. A startup error stops the process with a diagnostic.

A new demo installation creates three accounts. Each password equals its
username.

| Username    | Role or permissions                                |
| ----------- | -------------------------------------------------- |
| `admin`     | Administration, model management and process start |
| `requester` | Requester role and process start                   |
| `reviewer`  | Reviewer role                                      |

Demo startup serves only loopback. Disable it for other installations. A new
non-demo installation requires an explicit initial administrator password.
Existing users, credentials and roles survive restart. Switching demo settings
does not rewrite an existing database. Use a separate SQLite file or PostgreSQL
database for a separate installation.

| Environment variable                | Meaning                                                                                                          |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GETRIEBE_DEMO`                     | `true` by default. Set `false` to initialize without the demo accounts.                                          |
| `GETRIEBE_EXAMPLES`                 | Defaults to the demo setting. Set `false` to skip the sample models.                                             |
| `GETRIEBE_ADMIN_USERNAME`           | Initial non-demo admin name. Defaults to `admin`.                                                                |
| `GETRIEBE_ADMIN_PASSWORD`           | Initial non-demo admin password. Required for the first non-demo start.                                          |
| `GETRIEBE_HOST` and `GETRIEBE_PORT` | Listener. Defaults to `127.0.0.1:3000`.                                                                          |
| `GETRIEBE_STORAGE`                  | `sqlite` or `postgres`. Defaults to `sqlite`.                                                                    |
| `GETRIEBE_SQLITE_PATH`              | SQLite file path for this installation.                                                                          |
| `GETRIEBE_POSTGRES_URL`             | PostgreSQL connection URL. Defaults to the local Compose database when PostgreSQL is selected.                   |
| `GETRIEBE_SECURE_COOKIES`           | Set `true` when a loopback reverse proxy terminates HTTPS. The proxy must supply the external host and protocol. |

Use `docker compose up -d --wait postgres` and `GETRIEBE_STORAGE=postgres`
to select the bundled local PostgreSQL database `getriebe` at
`127.0.0.1:55432`. PostgreSQL TLS and password configuration are documented
in the [storage design](docs/effect-design.md#native-storage). See the
[persistence contract](../../packages/persistence/README.md) for the database
assumptions and local contract tests.

## Verify over HTTP

- `GET /api/v1/health/ready` returns `{"ready":true}` once ready, or
  `{"ready":false}` and 503 if the storage check fails while running.
- `GET /api/v1/session/csrf` returns the CSRF token for the current cookie
  or establishes an anonymous session and issues its cookie.
- `POST /api/v1/login` accepts a JSON object with `username` and `password`.
  It returns the current profile and establishes a session. Incorrect
  credentials return 401 with the same response for incorrect passwords and
  unknown accounts.
- `GET /api/v1/profile` returns the authenticated user's ID, username, display
  name, role keys and permissions.
- `POST /api/v1/logout` invalidates the current session and returns 204.

Use a cookie jar and request a token before login. Send the token in
`X-CSRF-Token` along with the current cookie on every write. Login rotates
the cookie and token. Fetch another token using the new cookie before
subsequent writes. Profile reads require only the cookie. The application uses
same-origin browser requests.

Authenticated sessions expire eight hours after login. A server restart
requires signing in again. The cookie is host-only, HTTP-only, SameSite=Strict
and Secure when configured for HTTPS termination.

`pnpm check` runs real HTTP tests for the authentication flow, session
revocation, readiness, and durable restart.

## Typed client and OpenAPI

The app exports `getriebeApi` for `HttpApiClient.make` and
`getriebeOpenApi()` for an OpenAPI 3.1 document. The document describes the
session cookie and CSRF header, including the anonymous CSRF handshake and
cookie rotation on login. In browsers, Fetch manages the same-origin session
cookie and hides `Set-Cookie` from application code. In Node.js, configure the
client with a cookie jar. With `HttpApiClient.make`, use `transformClient` to
add `X-CSRF-Token` to writes. Read the token from the session handshake and
refresh it after login, when the session rotates. OpenAPI is available through
the package export.

## Message Start Events

The [purchase request BPMN](../../packages/bpmn/fixtures/purchase-request-start.bpmn)
and its [XSD](../../packages/bpmn/fixtures/purchase-request.xsd) open an approval
task for the Reviewer role. Send both files to `POST /api/v1/model-validations`
or `POST /api/v1/deployments` with `Content-Type: application/json`. The body
has a `bpmn` string and a `schemaFiles` object mapping each BPMN Import location
to its XSD text. Fetch a version's files from
`GET /api/v1/model-versions/{versionId}/schema-files`. BPMN-only submissions
can still use `application/xml`.

Authorize an integration's account for each exact message type. Read the
account ID through `GET /api/v1/profile` on its session. Configure
`GETRIEBE_MESSAGE_SENDER_GRANTS` before starting the CLI:

```json
[
  {
    "accountId": "00000000-0000-4000-8000-000000000001",
    "messages": [
      {
        "namespace": "urn:example:procurement",
        "id": "PurchaseRequestSubmitted.V1"
      }
    ]
  }
]
```

Replace the sample UUID with the actual account ID. An embedded server can
supply the same mapping through `ServerOptions.messageSenderGrants`.
Use that account's authenticated session and CSRF token for
`POST /api/v1/messages`:

```json
{
  "message": {
    "namespace": "urn:example:procurement",
    "id": "PurchaseRequestSubmitted.V1"
  },
  "messageId": "erp-request-4711",
  "payload": { "requestId": "ERP-4711", "amount": "1000.25" }
}
```

The response identifies the receipt, process instance and published version.
Use `GET /api/v1/messages/{receiptId}` with the sending account to read it back.
Keep the same message ID, type and JSON payload when retrying. A duplicate
returns the first receipt, even if a later deployment has removed that Start
Event. Different content under the same sender and message ID returns a
conflict. A new delivery selects the latest startable version of the owning
process series and requires an event for the exact message type in that version.
Changing the grants requires restarting the server. Removing a grant also
removes access to existing receipts for that type.

## Correlated messages

Register an outgoing transport with `defineMessageAdapter` and pass it in
`ServerOptions.messageAdapters`. The adapter defines the exact message
contract and maps values in a required recipient field to account IDs.
Getriebe stores the activation, outgoing message ID, selected account and
reply correlation before invoking the adapter. The adapter receives the
typed payload and the outgoing ID when it submits the message.

An accepted transport result includes a reference and completes the Send
Task. A confirmed rejection leaves a retryable dispatch. An uncertain
result remains visible in the administrator's instance view. The dispatch
stays open until a configured adapter verifies a transport acceptance.

Use `GET /api/v1/message-dispatches/{dispatchId}` as an administrator to
inspect the dispatch and its history. Post to its `attempts` subresource to
retry a confirmed rejection with the original outgoing ID. Post a
`{ "reference": "..." }` object to its `acceptance` subresource to verify
an uncertain result with the adapter. Only the account selected for an
exchange and authorized for the exact reply type may submit the reply.
The receipt reports `buffered` before the catch becomes active and
`consumed` after the reply advances the instance.

An Event-Based Gateway opens a single message wait and its relative timer
when reached. A previously buffered reply is processed at entry. Otherwise
the first committed action selects the branch. A reply can still select the
message branch after the timer becomes due if the timer has yet to commit.
Once the timer wins, the first valid subsequent reply receives a
`late` receipt. It appears beside the correlation ID and receipt time in
the instance view. A scope withdrawal closes the exchange and changes a
buffered receipt to `cancelled`.

## User Task deadlines

The Effect server advertises `boundary-timer` for new SQLite and PostgreSQL
schemas, including in-memory SQLite. Existing schemas keep their capabilities
and continue to accept existing models. To use timers, start with a new
database or PostgreSQL schema. Check `GET /api/v1/capabilities` before deploying
a timed model.

Timed tasks expose an optional UTC `dueAt`. The server automatically
processes pending deadlines, including deadlines that elapsed while it was
stopped. A task completed before the timer transaction wins follows its
regular path. The timeout path makes the previous task and attempt
`withdrawn` and adds one system event. An authorized late action returns
`409 task-withdrawn`. The previous task remains accessible according to the
existing visibility rules.

The two extended order examples in `examples/` use `PT48H` and `PT1M`.
Create a role with key `senior-reviewer`, assign it to the senior reviewer,
and deploy either BPMN file. On timeout, the assigned role receives the
Senior review task. The standard bootstrapped order example remains the
starting point for the shorter workflow walkthrough.

Use `pnpm --filter @getriebe/server verify:deadline` with Quint 0.35.0 to
typecheck, run four model scenarios and sample 1,000 traces with 24 steps.
The model covers two activations of one task, a before-due/due clock and
observable transaction outcomes, including recovery on a lost acknowledgement.
It does not model a physical database, millisecond times, queue capacity or
liveness. The HTTP tests named `Interrupting User Task deadlines` exercise
the corresponding persistence and workflow behavior against actual adapters.
For the cross-application browser test, build the workspace and run
`pnpm --filter @getriebe/server test:deadline-browser` with
`GETRIEBE_TEST_CLOCK_FILE` pointing to a disposable file containing UTC
epoch milliseconds. The test server listens on loopback at port 5190 by
default and uses an in-memory database. For a restart test, set
`GETRIEBE_TEST_SQLITE_PATH` to an isolated SQLite file.

## Parallel review rounds

`examples/order-approval-with-parallel-reviews.bpmn` accepts an order amount
and a list of review kinds. Create the `budget-reviewer`,
`purchasing-reviewer` and `compliance-reviewer` roles before deployment.
The model binds the role keys at deployment and checks current membership
when a reviewer claims or completes a task. Complete each claimed item
with `result: { reviewVote: true }` or `false`. The last completion
publishes the ordered collection and routes the order. Completing the
requester's revision task with a new amount resubmits the order.
For a combined example, deploy
`examples/order-approval-with-reviews-and-deadline.bpmn`. A unanimous review
then opens a separate **Confirm order** task with a one-minute deadline.
Create the `senior-reviewer` role for its **Senior sign-off** timeout path.

Run `pnpm --filter @getriebe/server verify:parallel-review` with Quint 0.35.0
on `PATH`. The command typechecks the model, runs three scenarios and checks
four invariants in 2,000 seeded simulations of up to 30 steps. The bounded
scenario uses two rounds with two or three items and models atomic votes,
restart, stale work and commit readback. Database isolation, authorization
and network transport are exercised in the HTTP tests instead. The
`parallel reviews` suite covers a restart before and after publication,
resubmission, overlapping completions, rollback, and attempt readback.
Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable instance and run
`pnpm test:postgres` to include PostgreSQL.

## Shared review through Call Activities

Create the three review roles and `senior-reviewer`, then deploy these BPMN
documents in order:

1. `examples/review-round.bpmn`
2. `examples/order-approval-with-shared-review.bpmn`
3. `examples/investment-approval.bpmn`

Start the order with `{"data":{"orderAmount":"9500"}}` or the investment with
`{"data":{"investmentAmount":"9500"}}`. Both call the published **Review
round**, which takes a decimal `amount` and returns boolean `approved`.
The decision table opens budget and purchasing reviews below 10,000 and
adds compliance at 10,000 or above. Complete each review with its
`reviewVote`. The order starts confirmation after approval or opens
revision after rejection. A revised order starts a fresh call with its new
amount. The investment records the result in `investmentApproved`.

Inspect `callHistory` on the instance and `callBindings` on the caller model
version. Both examples can share one target version, and redeploying Review
round alone leaves their existing bindings intact.

## User and role administration

The administrator can create, read, change, disable, and delete users under
`/api/v1/users`. Change your password at `POST /api/v1/profile/password`
using `currentPassword` and `newPassword`. Administrators can reset another
user's password at `POST /api/v1/users/{userId}/password`. Either password
change invalidates that user's sessions. Disabling a user also invalidates
their sessions.

Use `PUT /api/v1/users/{userId}/roles` with a complete `roles` list to update
role membership. The administrative `administrator` flag is independent of
the optional `permissions` list. That list configures the global
`model_manage` and `process_start` permissions. Neither grants a
task's required role implicitly.

Role keys are case-sensitive ASCII XML NCNames, up to 128 characters. They
do not change when a role is renamed. Roles referenced by users or retained
workflow history, and users referenced by process history, cannot be deleted.
At least one active administrator remains available. User and role lists
allow a 1–100 item page size, defaulting to 25. Follow the opaque
`nextCursor` on the same list endpoint.

## Models and deployments

Model mutations require the `model_manage` permission, including for
administrators. They use the same authenticated session and CSRF headers as
other protected writes. Send one UTF-8 BPMN document as `application/xml`.
The [BPMN import profile](../../packages/bpmn/README.md) defines the accepted
subset and compatibility rules.

| Request under `/api/v1`                                                                      | Result                                                                                                           |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `POST /model-validations`                                                                    | A validation report without changes to stored models.                                                            |
| `POST /deployments`                                                                          | New deployment and model version on success, with status 201 and its `Location`.                                 |
| `GET /deployments/{deploymentId}`                                                            | Deployment metadata and the saved report.                                                                        |
| `GET /models` and `GET /models/{modelId}`                                                    | Visible models and their latest startable versions, if any.                                                      |
| `GET /models/{modelId}/versions`                                                             | Visible versions in deployment order. Use `includeArchived=true` to include archived versions in scope.          |
| `GET /model-versions/{versionId}`                                                            | Version metadata and role bindings as captured at deployment.                                                    |
| `GET /model-versions/{versionId}/bpmn`                                                       | Original submitted XML.                                                                                          |
| `GET /model-versions/{versionId}/start-data-schema`                                          | JSON Schema with `x-getriebe-type` and the version's declared fields.                                            |
| `POST /model-versions/{versionId}/archive` and `POST /model-versions/{versionId}/reactivate` | Change availability for new starts. Both return 204 and take no body. Repeating the current state adds no event. |
| `GET /models/{modelId}/history`                                                              | Deployment, archive and reactivation events.                                                                     |
| `GET /capabilities`                                                                          | The configured server's model capabilities.                                                                      |

Reports carry the structural result, diagnostics, the behavior checker
version and property results with applicable bounds. A well-formed model
with blocking findings gives a 200 report for preflight and a 422
`invalid-model` problem with the same report for deployment. Malformed XML
is a 400 error and an unsupported media type is 415. Unknown behavioral
results are warnings. Missing runtime capabilities and unknown referenced
roles or handlers block deployment.

A successful write creates a distinct version even for identical XML. The
identity is the pair of BPMN target namespace and Process ID. Each model's
version numbers increase with successful deployment, and archive and
reactivation preserve that order and the stored XML. The successful write
also records the actor and the then-current names of bound server roles.
A referenced role cannot be deleted. Deployment metadata and full model
history are available to administrators and model managers. Start
permission gives access to startable versions. Runtime composition can grant
access to another exact version when the user can access an instance on that
version.

List cursors apply to the same endpoint and filters. Models sort by model ID,
versions by version number and history by server time with an event-ID
tie breaker. Each request checks current permissions.

Long and decimal start data use strings, with the field type identified by
`x-getriebe-type`. Process fields in this import profile can be left unset at
start. Task input availability is a separate execution rule. JSON Schema
alone does not enforce the numeric ranges and exact decimal constraints.

## Process instances

A caller with process start permission sends
`POST /api/v1/models/{modelId}/instances` with a session and CSRF token.
The optional `versionId` pins the start to that version's schema, even when
a newer version exists. Without it the server selects the latest startable
version. An archived version cannot start a new instance. Existing instances
retain their original version, including after an ordered restart.

Supply starting fields in `data`. Booleans use JSON booleans. Decimal and
long values use exact strings. An omitted `data` object means empty start
data and explicit null is rejected. A 201 response includes the instance's URI
in `Location`. A process route that encounters an execution issue remains
active and exposes the issue in the instance detail.

Use `GET /api/v1/instances` to list visible instances and
`GET /api/v1/instances/{instanceId}` to read the instance and its data.
The list supports `modelId` and `status` filters plus `limit` and `cursor`.

### Embedded decision execution

The Effect runtime advertises `business-rule-task` and accepts the
[embedded DMN profile](../../packages/bpmn/README.md#embedded-decision-tables).
Evaluation reads the bound decimal in the instance's published model version.
The instance transaction applies the string-list output and progresses the
task. It also appends an entry to `decisionHistory` on
`GET /instances/{instanceId}`. Entries contain the execution ID, BPMN task
ID, decision table ID, matched rule ID, timestamp, and the Sub-Process path
when applicable. The instance's `versionId` identifies the published table.
The history field is omitted until the first successful decision.

A missing or invalid input at evaluation produces the
`invalid-decision-input` instance issue at the Business Rule Task. The
following step stays inactive.

### Script Task execution

The Effect server supports the Getriebe expression dialect through the
`script-task-expression` capability. Preflight and deployment check the
[Script Task profile](../../packages/bpmn/README.md#script-tasks).
At runtime the output association, the progressed snapshot and any following
task activation commit in the same transaction. Once committed, the process
continues from that snapshot with the deployed model version. Before commit,
the initiating action can be retried with the same version and inputs.
An evaluation failure records a `script-task-error` instance issue at the
BPMN element, leaves the output untouched and stops progression.

Enable JavaScript Script Tasks by setting
`GETRIEBE_JAVASCRIPT_SCRIPT_TASKS=true`. In a composed server, pass
`javascriptScripts: { timeoutMs: 100 }` to `makeServer`. The optional CLI
setting `GETRIEBE_JAVASCRIPT_SCRIPT_TIMEOUT_MS` defaults to 100. The
`script-task-javascript` capability reports whether the server accepts
`text/javascript` models. Preflight checks the function-body syntax.
Activation checks the synchronous result against the output port.
If the server is restarted with JavaScript disabled, a previously deployed
instance reaching a JavaScript Script Task records a problem at that task.
Only deploy JavaScript models you have approved as trusted application code.

## Worklist

After an instance activates a User Task with all required inputs, eligible
users see an item in `GET /api/v1/worklist`. Role-pool tasks are offered to
role members. Personal tasks are assigned immediately to the account resolved
from the modeled process field; if a role is also modeled, the account needs
that role. Personal tasks cannot be claimed or released, and deactivation or
role removal leaves their personal assignment intact. Its detail at
`GET /api/v1/tasks/{taskId}` includes the frozen inputs of the current attempt
and its result schema. Claim and release take no request body. Complete sends
the current `attemptId` and the typed `result`. Assignment and accepted
results are committed together with their history and workflow state.

A task attempt that reads or writes process data captures the version of the
instance's flat dataset. Completing another task that writes data advances
that version. A stale completion returns `409 data-conflict` and keeps its
assignment, inputs, and workflow position. The assignee can start a fresh
attempt with a bodyless `POST /api/v1/tasks/{taskId}/attempts` and decide again
from the new inputs. Attempt resources remain available by their IDs.

## Service tasks

Register a synchronous handler with `defineServiceHandler` or an Effect-based
handler with `defineEffectServiceHandler` when composing the server.
A handler receives typed inputs and an execution context containing its
instance, version, execution and attempt IDs. Use the attempt ID to
correlate calls to external systems.

```ts
import { defineServiceHandler, makeServer } from "@getriebe/server";
import { Effect } from "effect";

const makeReceipt = defineServiceHandler(
  { inputs: { amount: "decimal" }, outputs: { receipt: "string" } },
  ({ amount }) => ({ receipt: { kind: "string", value: amount.value } }),
);

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* makeServer({
        serviceHandlers: new Map([["receipt", makeReceipt]]),
      });
      yield* server.listen({ host: "127.0.0.1", port: 3000 });
      return yield* Effect.never;
    }),
  ),
);
```

The BPMN service binding names the handler and supplies matching input and
output ports. Deployment checks the names and declared types. An activity
with unset required inputs waits before creating a runnable attempt. A
pending attempt appears as a waiting service execution. Each actual
activation has its own execution ID, including activations on separate
loop iterations.

The server freezes inputs and their data version, claims a pending attempt
in storage and calls the handler outside that transaction. It accepts captured
results, mapped data and workflow progression in one short transaction.
The completed attempt records the successful result and its timestamps
as part of that commit. A technical failure, invalid result or data
conflict holds the activity and does not write a successful result.

Authenticated users who can see the process instance can fetch
`GET /api/v1/service-tasks/{executionId}` and
`GET /api/v1/service-tasks/{executionId}/attempts/{attemptId}`. The latter
contains the frozen inputs, diagnostics and, after acceptance, the original
result. An administrator can explicitly start a new attempt with
`POST /api/v1/service-tasks/{executionId}/attempts`. It returns 201 with a
`Location` and a warning that a previous call may have had external effects.
An active attempt or a completed execution cannot be retried.

The local composition assumes one server owns dispatch for its datastore.
It allows up to four concurrent handler calls. On orderly shutdown the
server gives active calls up to 500 ms to finish. It records remaining
running attempts as unknown and leaves pending, unclaimed attempts for
startup dispatch. A server reopening the store never automatically invokes
an interrupted running attempt again. A late response from an unknown
attempt cannot advance the workflow. External effects can still occur after
shutdown or a failed data commit. The server provides neither general
cancellation nor exactly-once external execution. The API's technical
failure states do not represent standardized BPMN Errors or Service Faults.

## Task history

`GET /api/v1/tasks/{taskId}/history` shows the events belonging to a visible
Task in increasing `sequence` order. Each event records server time and its
origin. User actions retain the person's ID and display name at that time.
A release caused by an account or role change records the reason and the
administrator who caused it. Successful completion records the accepted
result and its attempt ID. Use the attempt ID to retrieve that attempt's
frozen inputs and result.

Model versions and Tasks retain the role key and the display name from
deployment and activation respectively. Historical access follows visibility
of the process instance. Individual accepted Service Task attempts preserve
their frozen inputs, result and the identity of an administrator who
requested a retry.

Lists return a `nextCursor` when more visible items are available. Keep the
same filters when resuming a list. Instances sort by creation time descending.
Worklist items sort by creation time ascending. The resource ID breaks ties.

## Demo models

The standard CLI starts in local demo mode. It deploys these models on its
first demo startup using the regular import, capability, behavior, and role
checks. Subsequent starts keep the deployed versions and the state of waiting
tasks. The saved original XML includes model diagrams.

| Model                                            | Scenario                                                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Order approval](examples/order-approval.bpmn)   | A requester submits an amount, and a reviewer decides. After rejection, the requester may revise the amount and resubmit, or withdraw the order. |
| [Parallel review](examples/parallel-review.bpmn) | A reviewer checks documents while the registered `check-amount` handler evaluates the amount. The process completes after both branches finish.  |

1. Start the server with `pnpm start` after building
   the workspace. Call `GET /api/v1/health/ready` to check startup.
2. Use the [session and CSRF flow](#verify-over-http) to log in as
   `requester` with password `requester`. List models at `GET /api/v1/models`
   and choose the model with process ID `orderApproval`.
3. Read the requester's account ID from `GET /api/v1/profile`. Start the displayed model version with
   `POST /api/v1/models/{modelId}/instances`. Send `versionId` and
   `data: { "amount": "125.50", "requesterId": "<account ID>" }`.
4. As `reviewer` with password `reviewer`, open the review task in
   `GET /api/v1/worklist` and claim it. Save the task ID and current attempt ID
   from its detail. You can stop and restart the server at this point, sign
   in again, and continue using the same attempt.
5. Complete the review with the current attempt ID and
   `result: { "approved": false }`. The requester now sees the revision task,
   already personally assigned without an additional claim.
   Complete it with a revised `amount` (a decimal string) and
   `withdraw: false` to return it for review, or `withdraw: true` to finish
   the order as withdrawn. The requester can inspect the outcome at
   `GET /api/v1/instances/{instanceId}` and view the task's history.

The parallel review handler returns `eligible: true` for amounts greater
than zero and at most 10,000. Document review takes an empty result object.
Use `GETRIEBE_EXAMPLES=false` to skip demo model provisioning on a new
installation, or `GETRIEBE_DEMO=false` for a separate installation with
operator-provided initial credentials. The programmatic server factory
enables model provisioning explicitly through `makeServer({ examples: true })`.

## Service dispatch verification

The [Quint model](verification/dispatch.qnt) describes one Service Task, up to
two attempts, and one orderly restart. A result can complete the task only
when it belongs to the current attempt. The model treats acceptance and
workflow progress as a single transition and abstracts over storage and
effects at the external service.

Install [Quint 0.35.0](https://github.com/quint-co/quint/releases/tag/v0.35.0)
from npm and make it available on `PATH`. From the repository root run:

```sh
pnpm --filter @getriebe/server verify:dispatch
```

Quint sets up its pinned Lean and Veil dependencies on first use. The
[Lean proof](verification/DispatchProof.lean) imports the same Quint model and
checks the invariant for all reachable states of that model.

The [shared HTTP test](../server-test/support/service-dispatch.ts) exercises one
trace against the server on SQLite and PostgreSQL. It keeps the retry running
while the original handler
returns, checks that the original attempt remains unknown, and then checks
that the retry's result advances the workflow.

## Message and timer verification

With [Quint 0.35.0](https://github.com/quint-co/quint/releases/tag/v0.35.0) on
`PATH`, run `pnpm --filter @getriebe/server verify:message-timer` from the
workspace root. The [Quint model](verification/message_timer.qnt) starts
with one active wait, one exchange and one valid reply identity. Time has
two phases, before the deadline and at or after it. The stored winner,
receipt and workflow continuation change atomically. The model tracks the
server's online status and whether the caller has confirmation for the
delivery. A successful replay confirms the stored receipt.

Five fixed scenarios cover reply wins before and at the deadline, a timer
win followed by a late delivery and its replay, and recovery from an
unknown reply outcome. A committed reply survives restart with its original
consumed receipt. A rolled-back reply leaves the timer eligible after
restart, so it can win and the replay is recorded as late.

From the workspace root, sample executions and explore the finite model:

```sh
quint run apps/server/verification/message_timer.qnt --backend=rust --seed=0x20261130 --max-samples=1000 --max-steps=12
pnpm --filter @getriebe/server verify:message-timer:tlc
```

The sample checked 1,000 traces up to 12 transitions. TLC, run with Java 21
and the TLC bundled with Apalache 0.62.4, exhausted the model's 15 distinct
reachable states (37 generated, zero queued). Both checks found no
invariant violation. The finite graph covers a single activation and the
specified interruption of the first reply attempt.

```sh
quint verify apps/server/verification/message_timer.qnt --backend=tlc --apalache-version=0.62.4 --step=faultyStep --invariants atMostOneContinuation --verbosity=3
```

The last command should fail. TLC reaches a committed reply with a lost
acknowledgement, restarts, and replays without consulting the stored
receipt. The resulting state has two reply continuations.

```sh
pnpm build
pnpm exec vitest run apps/server/test/message-race.test.ts
```

The Effect regression runs both unknown outcomes on SQLite and PostgreSQL
with injected faults around the commit. It checks the persisted instance
and receipt after reopening the store, and reads the winner and resulting
tasks through HTTP. Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable
database to include the PostgreSQL cases. A loopback database also enables
two relay tests on a local plaintext connection. They interrupt the
connection immediately before forwarding `COMMIT` or after PostgreSQL
acknowledges it. An inductive argument would be useful for a broader model
with successive wait activations or multiple workers.

## Local server tests

From the repository root:

```sh
pnpm --filter @getriebe/server test
pnpm test:contract
```

Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable database and run
`pnpm test:postgres` to include PostgreSQL cases. The server tests cover model lifecycle, user tasks,
service dispatch, transaction rollback and unknown commit outcomes,
and compatibility with the shared record format. The
[HTTP contract suite](../server-test/README.md) exercises the built CLI.

## Container image

Build from the repository root:

```sh
docker build -f apps/server/Dockerfile -t getriebe-server .
```

For a container reachable by a proxy, set `GETRIEBE_HOST=0.0.0.0`,
`GETRIEBE_DEMO=false`, and `GETRIEBE_SECURE_COOKIES=true`. Supply the initial
administrator password as a runtime secret and terminate HTTPS at the proxy.
Mount a writable volume at `/data` for SQLite persistence.

The **Container image** workflow builds `linux/amd64` and `linux/arm64`
and publishes a `sha-<commit>` tag to GHCR on every push to `main`.
It updates `latest` only if that commit is still at the tip of `main`.
Manual runs export an OCI archive by default. Enable `publish` on `main`
to push an image, and optionally supply a release version or update
`latest`. The run summary records the published digest.

### Embedded Sub-Process recovery evidence

Task summaries, task history and service task summaries can carry a
`scopePath` from the outermost active Sub-Process to the task's scope.
Each entry contains its opaque execution `id` and `bpmnElementId`. The
public process instance ID stays the same across review rounds. Instance
data shows process-level values. Local values are saved in the workflow
snapshot while their scope is active. Existing task and service history
retains its recorded inputs and results under the same permissions.

The nested recovery test runs against SQLite and PostgreSQL. It restarts
with a partial review and an open timer, checks the restored scope and task
identities, exercises the timeout path, rejects a stale completion after
re-entry, and completes both votes concurrently in the next round.

Install [Quint 0.35.0](https://github.com/quint-co/quint/releases/tag/v0.35.0)
and run `pnpm --filter @getriebe/server verify:embedded-subprocess` from the
repository. The model represents two entry rounds, two nested scopes, two
internal review paths and one timed path. It models accepted completions
and continuation as atomic state changes and samples up to 10,000 traces
with at most 20 steps. Its invariants cover execution ownership, complete
inner and outer work before continuation, and one continuation per round.
It abstracts away database drivers, data values, clock time and uncertain
commits. The HTTP recovery tests exercise the actual database transactions.

## Confirmation deadline verification

With [Quint 0.35.0](https://github.com/quint-co/quint/releases/tag/v0.35.0) on
`PATH`, run `pnpm --filter @getriebe/server verify:confirmation-deadline`
from the workspace root. The command type-checks the model, runs five
deterministic scenarios, and samples 10,000 traces of up to 20 steps with
the Rust simulation backend and seed `0x20261129`.

The model abstracts a confirmation, two timer candidates, one service attempt
per scope execution, and a revisit. Each accepted action represents a committed
transition. Restart preserves committed state. The invariants cover a single
exit and at most one reminder activation per scope, and require a current
running attempt for a service result. The scenarios include priority when both
timers are due and stale work after withdrawal or revisit. The simulation
does not model SQL, wall-clock scheduling, or the external handler's effects.

Run the HTTP and persistence scenarios with
`pnpm exec vitest run apps/server/test/confirmation-reminder.test.ts` after
`pnpm build`. Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable test database to
run the PostgreSQL cases alongside SQLite.

### Backoffice operations

The following administrator-only reads use the same session rules as the
problem overview.

- `GET /api/v1/admin/operations` returns the number of running instances,
  the number of open problems and open task executions grouped by model
  version, activity and age. Age bands are under one hour, one hour to under
  24 hours, and 24 hours or more. The response includes the reference time
  `asOf`.
- `GET /api/v1/admin/activities` lists individual open User and Service
  Task executions. Use `versionId`, `bpmnElementId`, `kind`, `state`, and
  `age` to filter before paging. Pass the report's `asOf` to reproduce its
  time buckets. The endpoint reads the current open work, so a task that
  closed since the report was loaded drops out of the list.
- `GET /api/v1/admin/instances/{instanceId}/execution` returns the stored
  task executions, including completed and withdrawn tasks, and the
  partially satisfied parallel joins from the instance's saved marking.
  Each waiting join identifies the incoming predecessors that have and
  have not arrived. Use the instance's version to fetch the corresponding BPMN.

For a disposable local run of _Parallel order checks_, build and start the
existing server and Worklist development tools:

```sh
pnpm --filter @getriebe/server... build
pnpm --filter @getriebe/server demo:backoffice
GETRIEBE_API_ORIGIN=http://127.0.0.1:5190 pnpm dev:worklist
```

The showcase server listens on loopback, seeds real instances at several ages,
and prepares one known service failure before any external call. Restart the
showcase server to reset its in-memory database. The standard demo and
deployment modes use their configured storage.
