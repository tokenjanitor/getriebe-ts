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

Each model samples atomic firing attempts with seed 42. The replay checks enablement, the outcome and reason, and the exact marking after each attempt. It also checks preservation of the input marking. A mismatch identifies the model, exported trace and step.

| Model                                                                                                                    | Simulation                                                                                              | TypeScript replay                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `firing.qnt` covers a weighted split, join and independent sinks with two initial tokens.                                | 500 traces of 12 attempts check disjoint live IDs, fresh allocation and preservation on rejection.      | 100 traces and 1,200 attempts cover all five firings, disabled attempts and one branch ending while another remains active.                 |
| `firing_self_loop.qnt` starts with `{3, 7}` and attempts explicit one-token bindings on a shared input and output place. | 50 traces of 6 attempts check the token balance, exact replacement and preservation on invalid binding. | 20 traces and 120 attempts include binding `7` to reach `{3, 8}` and rejecting the absent ID `6` while the transition is enabled.           |
| `firing_weighted_join.qnt` joins two tokens from the left and one from the right to produce two tokens.                  | 50 traces of 6 attempts check the arc weights, fresh output interval and preservation on rejection.     | 20 traces and 120 attempts include two explicit selections, a duplicate ID rejected while enabled and a disabled attempt after consumption. |

The results concern the sampled and replayed attempts on these fixed nets. The two explicit-binding models use small IDs and stay within both capacity limits. Unit tests separately exercise snapshot validation and roundtrips, source transitions and allocation bounds.

### Checked token allocation and place updates

Run `pnpm install --frozen-lockfile` from the workspace root, put Dafny 4.11.0 on `PATH`, and run `pnpm --filter @getriebe/petri verify:lemma`. The driver uses the pinned LemmaScript version and checks the original `src/token-allocation.ts` and `src/firing-tokens.ts`, with generated Dafny files in a fresh temporary directory.

For a successful firing, the token ID set of each place is its old set minus the IDs bound at that place, union the IDs allocated to that place. A valid marking belongs to the net and has globally distinct live IDs strictly below its safe-integer next ID. A valid binding has one selection per input place and selects exactly its input weight in distinct live IDs. Each output place receives a consecutive interval, in output arc order, whose length is its output weight. Places without a corresponding arc use an empty set or interval. A place can have both kinds of arc. The interval lengths and disjointness give the weighted token balance per place.

Capacity is checked after enablement and binding. The resulting live count must fit the 100,000-token limit. Both arc totals and the original live count are at most 100,000, so the intermediate count arithmetic is exact. The checked `bigint` planner accepts precisely when the old next ID plus the output count fits `Number.MAX_SAFE_INTEGER`, advances by that count on acceptance and preserves the counter on rejection. On acceptance every prefix sum and generated ID lies in the safe-integer range, and every output ID is at least the old next ID. This justifies representing the allocated IDs and resulting counter as TypeScript numbers.

Dafny checks the counter contract, the exact sequence of IDs within one allocation interval, and the exact set of IDs in a place update given the consumed and produced inputs. The contracts use mathematical integers and collection values. Their application trusts the LemmaScript translation and the Dafny toolchain. Binding validation, capacity wiring, assignment of intervals to places and preservation of the input marking across the full call are covered by source reasoning and runtime tests. The self-loop regression checks `{3, 7}` with binding `{7}` and expects `{3, 8}` independently of the returned token groups.

LemmaScript 0.6.16 reaches its translation boundary before proving the full method. To reproduce, copy `packages/petri/src` to a temporary directory, add `//@ verify` and `//@ ensures false` as the first two lines of the copied `PetriNet.fire` body, and run `pnpm --filter @getriebe/petri exec lsc check --backend=dafny /absolute/path/to/index.ts` on the copy. The probe stops at `new WeakMap<Marking, PetriNet>()`. Adding `//@ skip` immediately before `ownerOf` in the copy exposes a second translation error at `new Marking(this, ...)`. The deliberately impossible postcondition is a probe for reaching the prover.

### Veil firing and retirement model

Install Elan and put `lake` on `PATH`. From the workspace root, run `pnpm --filter @getriebe/petri verify:veil`. The local Lake project in `verification/veil` pins Lean and Veil. Its manifest pins the transitive dependencies, including the native cvc5 integration. The first run fetches and builds the toolchain dependencies. Later runs reuse the local Lake build.

`Firing.lean` models firing, draining and rejection. The finite model check uses `Fin 4`, and the inductive checks use Lean reconstruction with SMT trust disabled. Fresh allocation is a guard of the model.

The trace check records the live input and output IDs and the next ID after each TypeScript attempt. For these traces, the IDs below the next ID are the issued IDs, and issued IDs absent from the live places have retired. Each query gives a TypeScript ID the same immutable Veil name throughout that query. The check covers a seven-attempt trace with interleaved firing and draining, and a five-attempt trace with batch draining. The model can choose action arguments consistent with the observed markings.

The counterexample changes the output of the second firing to the already drained ID while retaining the next ID and the size of each observed set. Veil accepts the altered trace with per-state renaming and rejects it with immutable names across the trace. This compares the particular observed executions on the fixed two-place net.
