# Embedded workflow engine

`@getriebe/workflow` executes a sequence with a start, optional intermediate steps, and an identified end. It implements part of the shared **WF-001** embedded-engine contract, **WF-002** structure contract, and **WF-006** completion contract. The intermediate `step` is an immediate control-flow operation for embedded models. BPMN import and executable user and service activities have their own contracts.

```ts
import { Workflow } from "@getriebe/workflow";

const workflow = new Workflow({
  id: "register-document",
  nodes: [
    { id: "start", kind: "start" },
    { id: "register", kind: "step" },
    { id: "registered", kind: "end" },
  ],
  flows: [
    { id: "start-register", source: "start", target: "register" },
    { id: "register-end", source: "register", target: "registered" },
  ],
});

let instance = workflow.start();
while (instance.status === "running") {
  instance = workflow.advance(instance).instance;
}
console.log(instance.status, instance.reachedEnds); // completed, ["registered"]
```

Construction checks unique IDs within the node and flow sets, valid endpoints, exactly one start, valid incoming and outgoing flow counts, and a single reachable sequence. Invalid graphs throw `WorkflowDefinitionError` with a stable code and, where known, the affected element ID.

`start()` creates a running instance. Each `advance()` executes one node and reports its ID alongside the next immutable instance. The instance completes once its end has fired and its control flow is exhausted. If execution cannot proceed, it yields a failed instance with a reason. Repeated advances of a terminal instance return it unchanged.

`instance.snapshot()` returns a string suitable for durable storage. Treat it as opaque and keep its model version alongside it. `restore(snapshot)` validates the representation against the exact definition and returns an instance owned by the new `Workflow`. The format is versioned, with compatibility across experimental releases unspecified. Snapshots belong to the application that stored them.

`pnpm check` builds the library and exercises the complete sequence, completion identity, snapshot roundtrip, and invalid and rejected execution cases against its exported API. The explicit control-flow cases covered by the Petri conformance check are described in the [Petri evidence](../petri/README.md). Persistence and transaction guarantees require separate integration evidence.

## Routing and iteration

A workflow may use exclusive and parallel gateways. Separate splits and joins
are represented by the node kind and its incident flows. In an exclusive split,
the first true condition in declared outgoing-flow order wins. The optional
default is considered after all conditions have returned false. A condition
evaluation error stops with a typed failure, just like a decision with no
matching or default route. Conditions use the versioned Getriebe expression
language and the workflow's declared fields.

Parallel splits activate every branch and a join consumes from each incoming
flow. Reaching an end only closes its own branch. Graph loops use one entry
and one regular exit, with an activity on each traversal. Graph loop shape at
the BPMN deployment boundary also checks supported split/join nesting.

Embedded steps may specify a before- or after-test activity loop. An optional
maximum is a positive safe integer. An exit check can advance the marking
without executing the activity. Iteration counts are retained in a snapshot.
The embedding supplies current typed data to each advance, so a later check
can observe changes introduced by the embedding. Human and external service
integration uses the same workflow contracts as those activities are added.

## Embedded Sub-Processes

A `subProcess` node contains a `scope` with its own `nodes` and `flows`.
IDs are unique across the definition. Each scope starts at its own start
node and has at least one end node. The Sub-Process consumes an incoming
flow and keeps one waiting token while its internal graph runs. Each internal
end consumes only its own path. When the internal marking is empty, the
Sub-Process completes and emits its outgoing flow exactly once. The
process's `reachedEnds` lists only process-level ends.

The workflow snapshot retains active scope tokens and local data.
`instance.scopeExecutions` identifies each active execution, its BPMN
node, its enclosing execution, and its own fields and values. Activities
expose their optional `scopeExecutionId`. Each entry has a fresh opaque
ID that survives snapshot restore. The structured BPMN graph allows at
most one active entry per Sub-Process node in a given process instance.

Declare local field kinds on the child scope. Read the active execution's
`data` and use `workflow.writeScopeData(instance, executionId, updates)`
to write its declared values. Tasks and conditions can access local and
ancestor data. The embedding supplies process-level data to `advance`.
On exit, the execution and its local values are removed. The embedding can
retain any needed task results in its own history.

## Call Activities

A `callActivity` node contains an already bound `target` workflow definition,
whose ID identifies its version. Its `inputs` and `outputs` map source fields to
target fields with matching value kinds. The target graph can reuse IDs from
the caller because it runs in its own model and data scope.

On entry, the workflow copies the declared inputs into a new execution.
`scopeExecutions` identifies this execution by an opaque ID and its
`targetVersionId`. Target activities use qualified runtime node IDs.
`splitCalledElementId` gives the calling node and the original element ID for
looking up the activity in the bound model. The active execution and local
inputs are part of the snapshot.

The caller waits until the target finishes. A successful advance returns
`callReturn`, the typed `dataUpdates` for caller fields, and the next instance.
Apply the update before advancing again. Root fields go into the data passed
to `advance`, and scoped fields go to the owning execution using
`writeScopeData`. Persist the update and the snapshot in one transaction.
An invalid required output raises `invalid-call-output` at the call and
produces no data update or outgoing token.

## Activity boundary

A `userTask` or `serviceTask` node requires an explicit companion to carry out its work. Call `advance(instance, processData)` to progress the workflow. When a task can start, `activatedActivity` identifies the node, kind, one-based iteration and opaque occurrence ID. A task with missing `requiredInputs` waits for data. Other enabled branches can still advance, and a workflow waiting for work remains running. `instance.activities` lists the current occurrences and keeps their identity across snapshot restore.

The companion records and completes a specific occurrence with `completeActivity(instance, id)`. Unknown, stale or terminal occurrences raise `WorkflowActivityError`. After completion the caller can advance with updated process data, including the result of the work. A new loop iteration creates a different occurrence ID. Keep snapshots, task updates, data and audit consistent in the surrounding transaction. Roles, input/result mappings, execution attempts and external handlers belong to the surrounding composition. These boundaries support **WF-007** and **WF-008**.

## Business Rule Tasks

A `businessRuleTask` node binds a normalized table to one declared decimal
`inputField` and one declared string-list `outputField`. Each rule has an ID,
exact decimal bounds with inclusion flags, and a fixed string list. The
selected rule, table, node, and opaque execution ID are returned in
`advance().decision`. The corresponding output is in `advance().dataUpdates`.

Apply the update to its declared field before advancing again. For a local
field, use `writeScopeData` with its active owning scope. For a process field,
include the update in the next call's process data. Persist the output patch,
decision, and returned snapshot together to retain the outcome after restore.
An invalid or missing decimal produces `invalid-decision-input` at the task
and leaves the following step inactive.

## Script Tasks

In a public `WorkflowDefinition`, add a `scriptTask` node with a
`scriptFormat`, inline `script`, named `inputs` and one entry in `outputs`.
Input bindings use `source` to select a field and the output uses `target`.
Each port has a declared `kind` that must match the bound field. The
`EXPRESSION_SCRIPT_FORMAT` export selects the built-in Getriebe expression
dialect. The constructor checks source syntax, port references and the result
type. A script reads values by port name.

```ts
const evaluateVotes = {
  id: "evaluateVotes",
  kind: "scriptTask",
  scriptFormat: EXPRESSION_SCRIPT_FORMAT,
  script: "all(reviewVotes)",
  inputs: [{ name: "reviewVotes", kind: "boolean-list", source: "votes" }],
  outputs: [{ name: "approval", kind: "boolean", target: "approved" }],
} satisfies WorkflowNode;
```

`advance` runs the task synchronously and returns its opaque occurrence ID,
node ID and optional `scopeExecutionId` in `script`. It returns the typed
output keyed by its bound field in `dataUpdates`. Apply the update before the
next advance. For a process field, include it in the next call's process data.
For a local field, use `writeScopeData` with the active owning scope. Save the
result and updated snapshot together so restore can continue from the committed
state. A script failure returns `script-task-error` at the node and leaves
its output and continuation uncommitted.

The `ScriptEvaluator` contract separates compilation and synchronous
evaluation. Compilation receives the source, input kinds by port name and
the result kind. Execution receives the declared inputs in the process-value
wire encoding. The workflow validates the returned value against the result
kind before firing the transition.

### JavaScript in Node applications

Import `createJavaScriptEvaluator` from `@getriebe/workflow/node` and pass
the evaluator in the second argument of `new Workflow`.

```ts
import { Workflow } from "@getriebe/workflow";
import { createJavaScriptEvaluator } from "@getriebe/workflow/node";

const workflow = new Workflow(definition, {
  scriptEvaluators: [createJavaScriptEvaluator({ timeoutMs: 100 })],
});
```

Use `scriptFormat: "text/javascript"` and a function body such as
`return inputs.reviewVotes.every(vote => vote === true);`. Script values
use the process-value encoding: strings and Booleans, arrays of those
types, and strings for exact `long` and `decimal` values. The evaluator
copies the inputs into a fresh Node VM context for each activation. Its
time limit covers the call, result copy and context microtasks. Scripts
must return a synchronous, repeatable result. Use Service Tasks for
external work. Approve the script source as trusted application code.

## Interrupting User Task timers

Add a `boundaryTimer` node with its own `id`, the User Task ID in `attachedTo`,
and a positive `durationMs`. Its outgoing flow starts at the timer node. The
attachment has no incoming flow. The BPMN importer exposes the same node
fields and checks the structured profile, including XOR merges and AND joins.

Call `advance(instance, data, { now })` with a UTC epoch millisecond timestamp
on steps that activate a timed task. The returned activity has `dueAt` in the
same units. The instance exposes the earliest pending timer as `nextTimer`
and saves every active deadline in its snapshot. `WorkflowTimeError` reports
missing or invalid clock input and a due time beyond the supported UTC range
of years 0001 through 9999. The caller may retry the step with valid time.

Call `fireDueTimer(instance, now)` to try the earliest timer, or pass an
occurrence ID as the third argument to select one. The result is `ignored`
when the timer is early, missing, or stale. A `fired` result returns the new
instance, the timer identity and due time, and the Boundary Event ID. A
`failed` result returns a failed workflow instance. After a fire, `advance`
continues the timeout path. A completion that consumes the occurrence first
can still succeed after the due time. A new activation has its own ID and
deadline.

The library returns immutable states. A caller coordinating a timer and a
task completion must serialize those commands or select one successor through
the same transaction that persists the snapshot. Each command must start from
the current committed snapshot.

### Intermediate timers and scope termination

An `intermediateTimer` node takes a positive fixed `durationMs`. Passing
`{ now }` to `advance` sets its due time when control reaches the event.
`instance.intermediateTimers` exposes the event node ID, a unique timer
occurrence ID in `activityId`, `dueAt`, and the embedded scope execution ID
when applicable. These timer occurrences also participate in `nextTimer`
and `fireDueTimer`. Their IDs and due times survive snapshot restoration.

A `terminateEnd` inside an embedded scope consumes its path and discards
remaining workflow state in that execution and its descendants.
`advance` reports the event and scope execution IDs plus the withdrawn
activities and timers in `termination`. The Terminate transition leaves the scope through its regular outgoing flow. The Effect server saves the withdrawal,
the outer progress and the triggering completion in one transaction.
A response from withdrawn Service Task work cannot write process data or
advance the workflow. An integration governs any external effect of an
already-started handler.

A Boundary Timer attached to a Sub-Process starts when its scope activates.
`instance.scopeTimers` exposes its deadline and scope execution ID. Passing an
eligible intermediate timer to `fireDueTimer` can fire a due enclosing
Boundary Timer instead, and the result identifies the event and timer that
won. The Boundary Timer withdraws the scope and follows the timeout flow.
`effectiveDueAt(activity)` returns the earliest own or enclosing deadline
that can withdraw an activity.
