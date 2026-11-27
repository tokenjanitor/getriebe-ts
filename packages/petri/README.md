# Petri net kernel

`@getriebe/petri` implements the shared specification's **NET-001 Firing** contract as a library. A caller defines places and weighted transitions, supplies a marking, and decides when to attempt a firing. It can run without a workflow engine or server.

```ts
import { PetriNet } from "@getriebe/petri";

const net = new PetriNet({
  places: ["available", "picked"],
  transitions: [
    {
      id: "pick",
      inputs: [{ place: "available" }],
      outputs: [{ place: "picked" }],
    },
    { id: "deliver", inputs: [{ place: "picked" }], outputs: [] },
  ],
});

const initial = net.initialMarking([{ place: "available", count: 1 }]);
const result = net.fire(initial, "pick");
if (result.status === "fired") {
  console.log(result.marking.count("picked")); // 1
  console.log(initial.count("picked")); // 0
}
```

- Arc weights are positive integers and default to one. A transition may have no inputs (source) or no outputs (sink). A sink consumes only its own inputs. Workflow completion belongs to the caller.
- A transition is enabled when each input place has enough tokens. The default binding takes the lowest available IDs at each input. An explicit binding supplies exactly the required distinct IDs for each input place. `fire` returns the resulting immutable marking and the consumed and produced token groups, or a tagged rejection. An attempt leaves the original marking intact.
- IDs start at zero and increase as tokens are produced. Sibling executions from the same marking can issue the same IDs. Freshness holds along one lineage, including when a faithful snapshot is restored. Store `marking.snapshot()` with the identity of its net definition. `net.restoreMarking` validates JSON-compatible snapshot data and restores the same token order and next ID. It verifies the place set and live IDs rather than reconstructing the history of issued IDs.
- The kernel supports up to 100,000 live tokens per marking and safe-integer IDs. A transition can be enabled by its input marking and still receive a `capacity` rejection when the result would exceed those limits.

## Local evidence

From the installed workspace, run `pnpm check` for the tests and `pnpm --filter @getriebe/petri verify:firing` for the executable model and trace comparison. The latter requires [Quint 0.34.0](https://github.com/quint-co/quint/releases/tag/v0.34.0) on `PATH` (for example, `npm install --global @informalsystems/quint@0.34.0`). The driver checks the version and uses the Rust simulator with a fixed seed.

The Quint model uses one fixed net with two initial input tokens, a weighted split, a join, and independent sink transitions. Each step attempts a firing atomically. On 500 sampled traces of 12 attempts each, the model checked disjoint live token IDs, fresh allocation above the prior next ID, and preservation of the entire marking on rejected attempts. The driver replayed 100 exported traces through the TypeScript package and compared enablement, outcome and every marking. The exported traces include all five firings, rejected attempts and one branch ending while its sibling still holds a token.

This evidence is sampled simulation and conformance testing for the modeled net. Unit tests separately exercise explicit bindings, snapshot validation and roundtrips, source transitions and allocation bounds. Exhaustive checks for arbitrary net definitions, workflow soundness and persistence guarantees require separate evidence.
