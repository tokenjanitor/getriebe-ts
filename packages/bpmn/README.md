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

The XML boundary rejects malformed XML and document type declarations. The
input is limited to 1,000,000 UTF-16 code units and 4,096 XML elements.
Models above 512 workflow nodes are rejected with a structural check
undecided diagnostic. The XML parser does not fetch resources. Structure
validation does not run the process or check whether a branch condition
can be true. Separate behavior checks address properties such as possible
completion and reachable deadlocks.
