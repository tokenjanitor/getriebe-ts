# BPMN import

`importBpmn(xml)` checks and normalizes the executable subset. Its result
contains either a model or machine-readable diagnostics with element IDs and
XML locations where available. Successful imports retain the submitted XML
string unchanged, including any diagram information. The normalized result
contains the named model, its typed fields and Resources, supported node
kinds and sequence flows in definition order. Guards and loop conditions
carry their source and effective expression language. The result is data
that can be serialized without storing executable closures.

The same import function can check a specific runtime configuration.
Pass `{ availableCapabilities }` to reject a model whose required capabilities
are absent. Without that option, a valid result establishes conformance to
the import profile. Deployment still resolves Resources to registered roles,
checks registered handlers and verifies runtime semantics.

The supported profile follows Getriebe contracts WF-002 through WF-009,
DATA-001 through DATA-003, and CHECK-001. See
[OMG BPMN 2.0.2](https://www.omg.org/spec/BPMN/2.0.2/PDF), §§8.2, 8.4, 10 and 13
for the XML exchange, task and routing constructs. Profile restrictions
include the following:

- The document has one process marked executable, one None Start Event
  with one outgoing flow and one or more None End Events. Each reachable
  task has one incoming and one outgoing flow. A BPMN abstract Task has
  no executable binding in this profile.
- Separate XOR and AND split and join gateways must form matching,
  properly nested regions. XOR preserves the order of non-default
  conditions. Any explicit outgoing list must be complete and agree
  with definition order after excluding the default. The profile
  requires boolean conditions on all non-default split outputs.
- A graph loop has one entry and one regular exit, contains no End
  Event and requires a User or Service Task on every traversal. A Standard
  Loop on either task has a boolean condition, a before/after check
  and optionally a positive safe integer maximum.
- A User Task references a role through one Potential Owner, a person
  through one Human Performer, or both. For the latter, Getriebe requires
  both the selected account and the modeled role. The Human Performer's
  Resource Assignment Expression must be a Formal Expression naming a
  declared string process field; the server interprets its value as a
  Getriebe account ID. These resolution and authorization semantics are
  Getriebe profile rules, not general BPMN interoperability guarantees.
  A local name or QName in the target namespace identifies a Resource.
- A Service Task's namespaced `handler` attribute under
  `https://tokenjanitor.github.io/getriebe/bpmn/extensions/v1` names its
  registered handler. Standard Operation invocation, transformations and
  optional or alternate task I/O sets are outside the import profile.
- An interrupting Boundary Timer attaches to one User Task and has exactly
  one outgoing flow. Its fixed `timeDuration` is a Getriebe string literal
  containing a positive ISO 8601 duration in days, hours, minutes and
  seconds, with up to three fractional second digits. The model retains
  the Boundary Event ID, attachment, effective language, source expression
  and exact duration in milliseconds. The timer requires `boundary-timer`
  and `expressions`. The structured region rules treat its path as an
  exclusive alternative to completion. A timed task cannot also define
  Standard Loop Characteristics.
- A scalar BPMN ItemDefinition identifies one of the four supported XSD
  types. Process-level Data Object and Property IDs are field names.
  Task ports refer to their scalar ItemDefinitions, belong to a single
  input or output set, and map directly to process fields of the same type.
- The importer accepts BPMN DI as display information. Unknown executable
  elements and attributes are diagnosed. The supported subset does not
  require a diagram.

## Embedded Sub-Processes

A plain BPMN `subProcess` becomes a `BpmnNode` with
`kind: "subProcess"` and a `scope: BpmnScope`. A scope has its own
`nodes`, `flows`, and local `fields`. The top-level model exposes its
scope directly through these same properties. Element IDs are document-wide.
A Sequence Flow connects nodes in its own scope. Typed references can resolve
declarations from the same scope and its ancestors. `bpmnNodes(model)`
iterates the complete node hierarchy in depth-first definition order.

Each scope must have one explicit None Start Event, at least one explicit
None or Terminate End Event, and a reachable, supported graph. The Sub-Process activity
has one incoming and one outgoing Sequence Flow in the enclosing scope.
A Sub-Process can have one interrupting fixed-duration Boundary Timer.
Sub-Process task ports and loop characteristics are outside the profile. Diagnostics inside a Sub-Process give its `scopeId`
alongside the offending `elementId` and XML location where available.

Required capabilities include `embedded-subprocess` plus the capabilities
of the enclosed graphs, including their tasks and expressions. The Effect
runtime supports the control-flow profile demonstrated by
[`embedded-parallel-ends.bpmn`](fixtures/embedded-parallel-ends.bpmn).
The scope's ordinary activities can combine typed bindings, supported
parallel Multi-Instance User Tasks and interrupting timers on individual
eligible User Tasks. Publication and input-write checks follow shared
fields through nested branches.

The fixture can be validated with
`xmllint --nonet --noout --schema "$schema_dir/BPMN20.xsd" packages/bpmn/fixtures/embedded-parallel-ends.bpmn`.
Place the five XSD files listed in the normative machine-readable documents
in the same directory. [OMG BPMN 2.0.2 schemas](https://www.omg.org/spec/BPMN/2.0.2/About-BPMN#Normative-Machine-Readable-Documents)

## Scope deadlines, intermediate timers and Terminate End Events

Attach an interrupting BPMN Boundary Timer to an embedded Sub-Process with
`attachedToRef`. It uses the fixed-duration expression profile and requires
`subprocess-boundary-timer` in addition to the base timer capability.
The timer starts when the Sub-Process activates. It leaves via its own
outgoing Sequence Flow after withdrawing the enclosed work.

Use a BPMN `intermediateCatchEvent` with one `timerEventDefinition` and
one `timeDuration`. The duration uses the same positive fixed-duration
expression profile as a Boundary Timer. The event needs one incoming and
one outgoing Sequence Flow. Its timer starts when a token reaches the event,
and fires once for that token. The required capability is `intermediate-timer`.

An `endEvent` with one `terminateEventDefinition` is supported inside an
embedded Sub-Process under the `terminate-end` capability. It withdraws
remaining work in that Sub-Process execution, including descendants. The
enclosing process follows the regular Sequence Flow out of the Sub-Process.
A None End Event consumes only its own path.

[`confirmation-reminder.bpmn`](fixtures/confirmation-reminder.bpmn) uses both
constructs. To validate that XML using the schema files described above, run

```sh
xmllint --nonet --noout --schema "$schema_dir/BPMN20.xsd" packages/bpmn/fixtures/confirmation-reminder.bpmn
```

## Embedded decision tables

The `business-rule-task` capability covers a BPMN Business Rule Task with
one embedded DMN 1.3 decision table. Store the complete DMN document as the
text body of `getriebe:decisionTable` under the task's BPMN
`extensionElements`. XML-escaped text and CDATA are equivalent. The
extension uses the Getriebe BPMN extension namespace documented above.
The Business Rule Task, I/O specification, and direct data associations
use BPMN elements.

Declare one decimal input port and one string-list output port. The DMN
input expression is the input port's name and has type `number`. The DMN
output name matches the output port's name and refers to a local DMN item
definition with `typeRef` set to `string` and `isCollection` set to
`true`. The model contains a single identified table with the Unique hit
policy and identified rules. Each input cell is a one-sided comparison or
a bounded interval with fixed decimal bounds. The intervals must cover the
decimal domain without intersecting. Each output cell is a literal list of
strings. An invalid cell or conflicting interval identifies its rule in the
task diagnostic.

The [minimal fixture](fixtures/business-rule-task.bpmn) contains the
extension, table, and bindings. From the repository root, use the normative
schema sets in separate directories and validate both documents.

```sh
fixture=packages/bpmn/fixtures/business-rule-task.bpmn
xmllint --nonet --noout --schema "$bpmn_schema_dir/BPMN20.xsd" "$fixture"
xmllint --xpath 'string(//*[local-name()="decisionTable"])' "$fixture" |
  xmllint --nonet --noout --schema "$dmn_schema_dir/DMN13.xsd" -
```

[OMG BPMN 2.0.2 schemas](https://www.omg.org/spec/BPMN/2.0.2/About-BPMN#Normative-Machine-Readable-Documents)
and [OMG DMN 1.3 schemas](https://www.omg.org/spec/DMN/1.3/About-DMN#Normative-Machine-Readable-Documents).

## Script Tasks

A BPMN `scriptTask` with `scriptFormat="application/vnd.getriebe.expression-v1"`
requires the `script-task-expression` capability. Store the source in its
`script` child as XML-escaped text or CDATA. Use standard BPMN input and
output ports with direct data associations to fields of the declared
types. A Script Task can declare zero or more inputs and must declare
exactly one output. The expression reads input port names and returns a
value of the output's declared type. The model validator checks bindings,
syntax, field references and result type at the task.

The [vote fixture](fixtures/script-task.bpmn) evaluates `all(reviewVotes)`
and binds the Boolean output to `approved`. To check the XML against the
[OMG BPMN 2.0.2 schemas](https://www.omg.org/spec/BPMN/2.0.2/About-BPMN#Normative-Machine-Readable-Documents),
place the five XSD files in the same directory and run this at the repo root.

```sh
xmllint --nonet --noout --schema "$bpmn_schema_dir/BPMN20.xsd" packages/bpmn/fixtures/script-task.bpmn
```

For JavaScript, use `scriptFormat="text/javascript"` and supply the
Node evaluator in the importer's `scriptEvaluators` option. The importer
checks function-body syntax, bindings and the `script-task-javascript`
capability. Execution checks the result value against the output kind.

## Validation boundaries

The XML boundary rejects malformed XML and document type declarations. The
input is limited to 1,000,000 UTF-16 code units and 4,096 XML elements.
Models above 512 workflow nodes are rejected with a structural check
undecided diagnostic. The XML parser does not fetch resources. Structure
validation does not run the process or check whether a branch condition
can be true. Separate behavior checks address properties such as possible
completion and reachable deadlocks.

## Message Start Events

Use a top-level Message Start Event with a versioned Message ID such as
`PurchaseRequestSubmitted.V1`. The Message references an ItemDefinition,
which references a named complex type from a local XSD import. The supported
payload type is a flat sequence of named `string`, `boolean`, `long` and
`decimal` elements. Each field occurs once or is optional. JSON carries
`long` and `decimal` as strings.

The event's Data Output uses the Message ItemDefinition. The
Data Output Association connects the event output to a process property of
the same scalar type as the selected payload field. Use an XPath Assignment
from `$OutputId/fieldName` to `$ProcessPropertyId`. Only a supplied optional
field is copied. Separate Start Events may bind different versions of a
message. The top-level process may also retain a None Start Event.

Pass the XSD text to `importBpmn(xml, { schemaFiles })`, keyed by its import
location. The importer resolves files from this map. The normalized Message
Start nodes can be passed to the workflow definition. Use
`workflow.startMessage(messageType, payload)` to obtain the instance and its
bound process values, then pass those values to `workflow.advance`.

The [BPMN fixture](fixtures/purchase-request-start.bpmn) and its
[XSD](fixtures/purchase-request.xsd) demonstrate the profile. Verify the
BPMN document using the [normative BPMN schemas](https://www.omg.org/spec/BPMN/2.0.2/About-BPMN#Normative-Machine-Readable-Documents):

```sh
xmllint --nonet --noout --schema "$schema_dir/BPMN20.xsd" packages/bpmn/fixtures/purchase-request-start.bpmn
```

## Correlated Send Tasks and Message Catch Events

A native Send Task uses a typed Data Input and direct XPath Assignments from
process fields to message fields. An Intermediate Message Catch Event uses
the same Data Output profile as the Message Start Event.

A Conversation groups the outgoing and incoming Message Flows. Its
CorrelationKey references one CorrelationProperty. Each of the two
Retrieval Expressions selects a required string from the corresponding
message payload. The Message Flows connect a Send Task and a later Message
Catch Event in the same execution scope to the same external participant.

The [purchase order exchange](fixtures/purchase-order-exchange.bpmn) uses a
Sub-Conversation to group the two Message Flows. The normative BPMN schema
allows one explicit Message Flow reference per Conversation node. Each
child Conversation references its own flow and the parent holds the key.
See [BPMN 2.0.2 §9.5](https://www.omg.org/spec/BPMN/2.0.2/PDF).

## Event-Based Gateway

A non-instantiating exclusive Event-Based Gateway has one incoming Sequence
Flow and two unconditional outgoing flows. One leads to an Intermediate
Message Catch Event and the other to an Intermediate Timer Catch Event.
Neither target has another incoming flow. The
[purchase order deadline model](fixtures/purchase-order-deadline.bpmn)
applies this profile after the Send Task.

The Behavior Checker explores both outcomes as alternatives. It uses a
marking search with configured limits and no clock or payload state.
Timer transitions can require an abstract completion witness. The server
tests separately exercise the persisted winner and the relative deadline.
