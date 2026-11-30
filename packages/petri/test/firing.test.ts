import assert from "node:assert/strict";
import { maxLiveTokens, PetriNet } from "@getriebe/petri";
import { test } from "vitest";

const net = new PetriNet({
  places: ["incoming", "left", "right", "unrelated"],
  transitions: [
    {
      id: "split",
      inputs: [{ place: "incoming", weight: 2 }],
      outputs: [{ place: "left" }, { place: "right" }],
    },
    { id: "end-left", inputs: [{ place: "left" }], outputs: [] },
    { id: "end-right", inputs: [{ place: "right" }], outputs: [] },
    { id: "source", inputs: [], outputs: [{ place: "incoming" }] },
  ],
});

test("weighted firing consumes the selected tokens and leaves independent branches active", () => {
  const before = net.initialMarking([
    { place: "incoming", count: 3 },
    { place: "unrelated", count: 1 },
  ]);
  assert.deepEqual(net.enabledTransitions(before), ["split", "source"]);
  const fired = net.fire(before, "split", [
    { place: "incoming", tokens: [2, 0] },
  ]);
  assert.equal(fired.status, "fired");
  assert.deepEqual(fired.consumed, [{ place: "incoming", tokens: [0, 2] }]);
  assert.deepEqual(fired.produced, [
    { place: "left", tokens: [4] },
    { place: "right", tokens: [5] },
  ]);
  assert.deepEqual(fired.marking.tokens("incoming"), [1]);
  assert.deepEqual(fired.marking.tokens("unrelated"), [3]);
  assert.deepEqual(before.tokens("incoming"), [0, 1, 2]);

  const leftEnd = net.fire(fired.marking, "end-left");
  assert.equal(leftEnd.status, "fired");
  assert.equal(leftEnd.marking.count("left"), 0);
  assert.deepEqual(leftEnd.marking.tokens("right"), [5]);
  assert.deepEqual(net.enabledTransitions(leftEnd.marking), [
    "end-right",
    "source",
  ]);
});

test("a self-loop replaces exactly the bound token without changing the input marking", () => {
  const loop = new PetriNet({
    places: ["loop"],
    transitions: [
      { id: "fire", inputs: [{ place: "loop" }], outputs: [{ place: "loop" }] },
    ],
  });
  const snapshot = {
    nextTokenId: 8,
    places: [{ place: "loop", tokens: [3, 7] }],
  };
  const before = loop.restoreMarking(structuredClone(snapshot));

  const fired = loop.fire(before, "fire", [{ place: "loop", tokens: [7] }]);
  assert.equal(fired.status, "fired");
  assert.deepEqual(fired.marking.snapshot(), {
    nextTokenId: 9,
    places: [{ place: "loop", tokens: [3, 8] }],
  });
  assert.deepEqual(fired.consumed, [{ place: "loop", tokens: [7] }]);
  assert.deepEqual(fired.produced, [{ place: "loop", tokens: [8] }]);
  assert.deepEqual(before.snapshot(), snapshot);

  assert.deepEqual(
    loop.fire(before, "fire", [{ place: "loop", tokens: [6] }]),
    {
      status: "rejected",
      reason: "invalid-binding",
    },
  );
  assert.deepEqual(before.snapshot(), snapshot);
});

test("rejects disabled, unknown and invalid bindings without changing the supplied marking", () => {
  const before = net.initialMarking([{ place: "incoming", count: 2 }]);
  const snapshot = before.snapshot();
  assert.deepEqual(net.fire(before, "end-left"), {
    status: "rejected",
    reason: "disabled",
  });
  assert.deepEqual(net.fire(before, "missing"), {
    status: "rejected",
    reason: "unknown-transition",
  });
  for (const tokens of [[0], [0, 0], [0, 2]]) {
    assert.deepEqual(
      net.fire(before, "split", [{ place: "incoming", tokens }]),
      {
        status: "rejected",
        reason: "invalid-binding",
      },
    );
  }
  assert.deepEqual(before.snapshot(), snapshot);
  assert.throws(() => before.count("missing"), /Unknown place/);
  assert.throws(() => net.isEnabled(before, "missing"), /Unknown transition/);
});

test("snapshot roundtrip preserves next token ID even after the live marking is empty", () => {
  const before = net.initialMarking([{ place: "right", count: 1 }]);
  const consumed = net.fire(before, "end-right");
  assert.equal(consumed.status, "fired");
  assert.equal(consumed.marking.size, 0);
  const persisted: unknown = JSON.parse(
    JSON.stringify(consumed.marking.snapshot()),
  );
  const restored = net.restoreMarking(persisted);
  const fired = net.fire(restored, "source");
  assert.equal(fired.status, "fired");
  assert.deepEqual(fired.produced, [{ place: "incoming", tokens: [1] }]);
  assert.equal(fired.marking.nextTokenId, 2);
});

test("restores canonical token ordering and validates stored place and ID invariants", () => {
  const marking = net.initialMarking([{ place: "incoming", count: 3 }]);
  const snapshot = marking.snapshot();
  const restored = net.restoreMarking({
    ...snapshot,
    places: snapshot.places
      .map(({ place, tokens }) => ({ place, tokens: [...tokens].reverse() }))
      .reverse(),
  });
  assert.deepEqual(restored.snapshot(), snapshot);
  assert.throws(
    () => net.restoreMarking({ ...snapshot, nextTokenId: 1 }),
    /Invalid snapshot token ID/,
  );
  assert.throws(
    () => net.restoreMarking({ ...snapshot, places: [] }),
    /Snapshot place set/,
  );
  assert.throws(
    () =>
      net.restoreMarking({
        ...snapshot,
        places: snapshot.places.map(({ place, tokens }) => ({
          place,
          tokens: place === "left" ? [0] : tokens,
        })),
      }),
    /Invalid snapshot token ID/,
  );
  const defaultFiring = net.fire(restored, "split");
  assert.equal(defaultFiring.status, "fired");
  assert.deepEqual(defaultFiring.consumed, [
    { place: "incoming", tokens: [0, 1] },
  ]);
});

test("rejects malformed definitions, foreign markings and exhausted allocation", () => {
  assert.throws(
    () => new PetriNet({ places: ["p", "p"], transitions: [] }),
    /Duplicate place/,
  );
  assert.throws(
    () =>
      new PetriNet({
        places: [],
        transitions: [{ id: "t", inputs: [{ place: "missing" }], outputs: [] }],
      }),
    /Unknown arc place/,
  );
  assert.throws(
    () =>
      new PetriNet({
        places: ["p"],
        transitions: [
          { id: "t", inputs: [{ place: "p", weight: 0 }], outputs: [] },
        ],
      }),
    /Invalid arc weight/,
  );
  assert.throws(
    () => net.initialMarking([{ place: "right", count: maxLiveTokens + 1 }]),
    /capacity/,
  );
  const other = new PetriNet({ places: ["incoming"], transitions: [] });
  assert.throws(
    () => net.enabledTransitions(other.initialMarking()),
    /different net/,
  );

  const snapshot = net.initialMarking().snapshot();
  const exhausted = net.restoreMarking({
    ...snapshot,
    nextTokenId: Number.MAX_SAFE_INTEGER,
  });
  assert.deepEqual(net.fire(exhausted, "source"), {
    status: "rejected",
    reason: "capacity",
  });
  assert.equal(exhausted.nextTokenId, Number.MAX_SAFE_INTEGER);
});

test("the allocation limit allows the final safe counter advance and then rejects production", () => {
  const multiOutput = new PetriNet({
    places: ["left", "right"],
    transitions: [
      {
        id: "source",
        inputs: [],
        outputs: [{ place: "right", weight: 2 }, { place: "left" }],
      },
    ],
  });
  const limit = Number.MAX_SAFE_INTEGER;
  const before = multiOutput.restoreMarking({
    ...multiOutput.initialMarking().snapshot(),
    nextTokenId: limit - 3,
  });
  const result = multiOutput.fire(before, "source");
  assert.equal(result.status, "fired");
  assert.deepEqual(result.produced, [
    { place: "right", tokens: [limit - 3, limit - 2] },
    { place: "left", tokens: [limit - 1] },
  ]);
  const expected = {
    nextTokenId: limit,
    places: [
      { place: "left", tokens: [limit - 1] },
      { place: "right", tokens: [limit - 3, limit - 2] },
    ],
  };
  assert.deepEqual(result.marking.snapshot(), expected);
  assert.deepEqual(multiOutput.fire(result.marking, "source"), {
    status: "rejected",
    reason: "capacity",
  });
  assert.deepEqual(result.marking.snapshot(), expected);
});

test("live capacity allows replacement at the limit and rejects growth", () => {
  const full = new PetriNet({
    places: ["bulk", "loop"],
    transitions: [
      {
        id: "replace",
        inputs: [{ place: "loop" }],
        outputs: [{ place: "loop" }],
      },
      { id: "grow", inputs: [], outputs: [{ place: "loop" }] },
    ],
  });
  const before = full.initialMarking([
    { place: "bulk", count: maxLiveTokens - 1 },
    { place: "loop", count: 1 },
  ]);
  const snapshot = structuredClone(before.snapshot());
  const replaced = full.fire(before, "replace");
  assert.equal(replaced.status, "fired");
  assert.equal(replaced.marking.size, maxLiveTokens);
  assert.deepEqual(replaced.marking.tokens("loop"), [maxLiveTokens]);
  assert.deepEqual(replaced.marking.tokens("bulk"), snapshot.places[0]?.tokens);
  assert.deepEqual(before.snapshot(), snapshot);

  assert.deepEqual(full.fire(before, "grow"), {
    status: "rejected",
    reason: "capacity",
  });
  assert.deepEqual(before.snapshot(), snapshot);
});
