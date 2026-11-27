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
