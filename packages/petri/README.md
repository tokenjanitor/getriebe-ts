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

From the installed workspace, run `pnpm check` for the tests and `pnpm --filter @getriebe/petri verify:firing` for the executable model and trace comparison. The latter requires [Quint 0.35.0](https://github.com/quint-co/quint/releases/tag/v0.35.0) on `PATH` (for example, `npm install --global @informalsystems/quint@0.35.0`). The driver checks the version and uses the Rust simulator with a fixed seed.

The Quint model uses one fixed net with two initial input tokens, a weighted split, a join, and independent sink transitions. Each step attempts a firing atomically. On 500 sampled traces of 12 attempts each, the model checked disjoint live token IDs, fresh allocation above the prior next ID, and preservation of the entire marking on rejected attempts. The driver replayed 100 exported traces through the TypeScript package and compared enablement, outcome and every marking. The exported traces include all five firings, rejected attempts and one branch ending while its sibling still holds a token.

This evidence is sampled simulation and conformance testing for the modeled net. Unit tests separately exercise explicit bindings, snapshot validation and roundtrips, source transitions and allocation bounds. Exhaustive checks for arbitrary net definitions, workflow soundness and persistence guarantees require separate evidence.

### Checked token allocation

Run `pnpm install --frozen-lockfile` from the workspace root, put Dafny 4.11.0 on `PATH`, and run `pnpm --filter @getriebe/petri verify:lemma`. The check uses the LemmaScript version pinned in this package and verifies the runtime `src/token-allocation.ts` in place, with generated Dafny files in a fresh temporary directory.

Dafny verifies that the counter advances exactly by the produced count if the operation fits the limit, stays unchanged on rejection, and remains inside the permitted range. The precondition requires a valid nonnegative incoming counter and output count. The firing code uses this helper's result. The guarantee depends on the LemmaScript translation and verifier. Token placement, runtime validation before this call and numeric encoding remain covered by tests.

### Veil firing and retirement model

Use a checkout of [Veil at `b1128cc5`](https://github.com/verse-lab/veil/tree/b1128cc5e0df337443b268e3c78dd2aaabf2706e) with its Lake manifest and Lean 4.35.0. Build with `lake build Veil` in that checkout. Back in this workspace, set `VEIL_CHECKOUT` to its path and run `pnpm --filter @getriebe/petri verify:veil`. `VEIL_CVC5_LIBRARY` can override the native library location inferred from the build. The tool needs a prebuilt local Veil environment for repeat runs.

The model tracks issued and retired IDs across firing, sink draining and rejected attempts. Veil explores 99 states over `Fin 4` and checks initiation and preservation of the model's invariants, with Lean reconstruction enabled and SMT trust disabled. The model assumes its fresh-ID guard and has two places. The TypeScript driver projects two actual execution traces into Veil queries over input, output, issued and retired sets. Veil finds an execution satisfying each projection. Token names can be renamed at each observation, so this is a check of those paths and set partitions. The exact numeric counter and allocation bound have separate code-contract evidence, and full correspondence for arbitrary Petri nets remains open.
