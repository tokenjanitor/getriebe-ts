import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type MarkingSnapshot, PetriNet } from "@getriebe/petri";

const places = ["input", "left", "right", "joined"] as const;
const net = new PetriNet({
  places,
  transitions: [
    {
      id: "split",
      inputs: [{ place: "input", weight: 2 }],
      outputs: [{ place: "left" }, { place: "right" }],
    },
    {
      id: "join",
      inputs: [{ place: "left" }, { place: "right" }],
      outputs: [{ place: "joined" }],
    },
    { id: "end-left", inputs: [{ place: "left" }], outputs: [] },
    { id: "end-right", inputs: [{ place: "right" }], outputs: [] },
    { id: "end-joined", inputs: [{ place: "joined" }], outputs: [] },
  ],
});

function record(value: unknown): Record<string, unknown> {
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return value as Record<string, unknown>;
}

function itfInteger(value: unknown): number {
  const encoded = record(value)["#bigint"];
  assert.ok(typeof encoded === "string" && /^(0|[1-9][0-9]*)$/.test(encoded));
  const number = Number(encoded);
  assert.ok(Number.isSafeInteger(number));
  return number;
}

function itfMarking(value: unknown): MarkingSnapshot {
  const marking = record(value);
  return {
    nextTokenId: itfInteger(marking.nextId),
    places: places.map((place) => {
      const elements = record(marking[place])["#set"];
      assert.ok(Array.isArray(elements));
      const tokens: readonly unknown[] = elements;
      return { place, tokens: tokens.map(itfInteger).sort((a, b) => a - b) };
    }),
  };
}

function replay(value: unknown, coverage: Set<string>): number {
  const entries = record(value).states;
  assert.ok(Array.isArray(entries) && entries.length === 13);
  const states: readonly unknown[] = entries;
  const initial = record(record(states[0]).s);
  assert.equal(initial.attempt, "init");
  let marking = net.initialMarking([{ place: "input", count: 2 }]);
  assert.deepEqual(marking.snapshot(), itfMarking(initial.marking));

  for (const entry of states.slice(1)) {
    const state = record(record(entry).s);
    assert.ok(
      typeof state.attempt === "string" && typeof state.accepted === "boolean",
    );
    assert.deepEqual(marking.snapshot(), itfMarking(state.before));
    assert.equal(net.isEnabled(marking, state.attempt), state.accepted);
    const result = net.fire(marking, state.attempt);
    if (state.accepted) {
      assert.equal(result.status, "fired");
      marking = result.marking;
      coverage.add(state.attempt);
      if (state.attempt === "end-left" && marking.count("right") === 1) {
        coverage.add("left ends while right waits");
      }
    } else {
      assert.deepEqual(result, { status: "rejected", reason: "disabled" });
      coverage.add("disabled");
    }
    assert.deepEqual(marking.snapshot(), itfMarking(state.marking));
  }
  return states.length - 1;
}

const expectedVersion = "0.34.0";
const version = execFileSync("quint", ["--version"], {
  encoding: "utf8",
}).trim();
assert.equal(
  version,
  expectedVersion,
  `Use Quint ${expectedVersion} for this evidence run`,
);
const model = fileURLToPath(new URL("./firing.qnt", import.meta.url));
const directory = mkdtempSync(join(tmpdir(), "getriebe-petri-"));
try {
  execFileSync("quint", ["typecheck", model], { stdio: "inherit" });
  execFileSync(
    "quint",
    [
      "run",
      model,
      "--backend=rust",
      "--max-samples=500",
      "--max-steps=12",
      "--seed=42",
      "--n-traces=100",
      "--verbosity=2",
      `--out-itf=${join(directory, "trace_{seq}.itf.json")}`,
    ],
    { stdio: "inherit" },
  );
  const files = readdirSync(directory).filter((file) =>
    file.endsWith(".itf.json"),
  );
  assert.equal(files.length, 100);
  const coverage = new Set<string>();
  let attempts = 0;
  for (const file of files) {
    const trace: unknown = JSON.parse(
      readFileSync(join(directory, file), "utf8"),
    );
    attempts += replay(trace, coverage);
  }
  assert.deepEqual(
    coverage,
    new Set([
      "split",
      "join",
      "end-left",
      "end-right",
      "end-joined",
      "left ends while right waits",
      "disabled",
    ]),
  );
  console.log(
    `Replayed ${attempts} TypeScript firing attempts across ${files.length} Quint traces.`,
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
