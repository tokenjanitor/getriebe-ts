import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Marking,
  type MarkingSnapshot,
  type NetDefinition,
  PetriNet,
  type PlaceTokens,
} from "@getriebe/petri";

interface AcceptedAttempt {
  readonly transition: string;
  readonly before: Marking;
  readonly after: Marking;
  readonly binding: readonly PlaceTokens[] | undefined;
}

interface ReplayScenario {
  readonly model: string;
  readonly definition: NetDefinition;
  readonly initial: (net: PetriNet) => Marking;
  readonly samples: number;
  readonly steps: number;
  readonly traces: number;
  readonly coverage: readonly string[];
  readonly observation: (attempt: AcceptedAttempt) => string | undefined;
}

const scenarios: readonly ReplayScenario[] = [
  {
    model: "firing",
    definition: {
      places: ["input", "left", "right", "joined"],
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
    },
    initial: (net) => net.initialMarking([{ place: "input", count: 2 }]),
    samples: 500,
    steps: 12,
    traces: 100,
    coverage: [
      "split",
      "join",
      "end-left",
      "end-right",
      "end-joined",
      "left ends while right waits",
      "disabled",
    ],
    observation: ({ transition, after }) =>
      transition === "end-left" && after.count("right") === 1
        ? "left ends while right waits"
        : undefined,
  },
  {
    model: "firing_self_loop",
    definition: {
      places: ["loop"],
      transitions: [
        {
          id: "replace",
          inputs: [{ place: "loop" }],
          outputs: [{ place: "loop" }],
        },
      ],
    },
    initial: (net) =>
      net.restoreMarking({
        nextTokenId: 8,
        places: [{ place: "loop", tokens: [3, 7] }],
      }),
    samples: 50,
    steps: 6,
    traces: 20,
    coverage: ["replace", "invalid-binding", "replaces 7 with 8 from {3, 7}"],
    observation: ({ before, binding }) =>
      before.nextTokenId === 8 && binding?.[0]?.tokens[0] === 7
        ? "replaces 7 with 8 from {3, 7}"
        : undefined,
  },
  {
    model: "firing_weighted_join",
    definition: {
      places: ["left", "right", "joined"],
      transitions: [
        {
          id: "join",
          inputs: [{ place: "left", weight: 2 }, { place: "right" }],
          outputs: [{ place: "joined", weight: 2 }],
        },
      ],
    },
    initial: (net) =>
      net.restoreMarking({
        nextTokenId: 8,
        places: [
          { place: "left", tokens: [2, 4, 6] },
          { place: "right", tokens: [7] },
          { place: "joined", tokens: [] },
        ],
      }),
    samples: 50,
    steps: 6,
    traces: 20,
    coverage: ["join", "invalid-binding", "disabled", "keeps 2", "keeps 4"],
    observation: ({ after }) => `keeps ${after.tokens("left")[0]}`,
  },
];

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

function itfMarking(
  value: unknown,
  places: readonly string[],
): MarkingSnapshot {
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

function itfBinding(value: unknown): readonly PlaceTokens[] | undefined {
  if (value === undefined) return undefined;
  assert.ok(Array.isArray(value), "Expected explicit binding groups");
  const groups: readonly unknown[] = value;
  return groups.map((group) => {
    const { place, tokens } = record(group);
    assert.ok(typeof place === "string" && Array.isArray(tokens));
    const ids: readonly unknown[] = tokens;
    return { place, tokens: ids.map(itfInteger) };
  });
}

function replay(
  scenario: ReplayScenario,
  net: PetriNet,
  file: string,
  value: unknown,
  coverage: Set<string>,
): number {
  const trace = `${scenario.model}, trace ${file}`;
  const entries = record(value).states;
  assert.ok(
    Array.isArray(entries) && entries.length === scenario.steps + 1,
    `${trace}: expected ${scenario.steps} firing attempts`,
  );
  const states: readonly unknown[] = entries;
  const places = scenario.definition.places;
  const initial = record(record(states[0]).s);
  assert.equal(
    initial.attempt,
    "init",
    `${trace}, step 0: expected initialization`,
  );
  let marking = scenario.initial(net);
  assert.deepEqual(
    marking.snapshot(),
    itfMarking(initial.marking, places),
    `${trace}, step 0: initial marking differs`,
  );

  for (const [index, entry] of states.slice(1).entries()) {
    const state = record(record(entry).s);
    const { attempt, accepted } = state;
    const step = `${trace}, step ${index + 1}`;
    assert.ok(
      typeof attempt === "string" && typeof accepted === "boolean",
      `${step}: malformed firing attempt`,
    );
    const context = `${step} (${attempt})`;
    const before = marking;
    const expectedBefore = itfMarking(state.before, places);
    assert.deepEqual(
      before.snapshot(),
      expectedBefore,
      `${context}: input marking differs`,
    );

    const binding = itfBinding(state.binding);
    const enabled = binding === undefined ? accepted : state.enabled;
    assert.ok(typeof enabled === "boolean", `${context}: malformed enablement`);
    assert.equal(
      net.isEnabled(before, attempt),
      enabled,
      `${context}: enablement differs`,
    );

    const result = net.fire(before, attempt, binding);
    assert.deepEqual(
      before.snapshot(),
      expectedBefore,
      `${context}: input marking changed`,
    );

    if (accepted) {
      assert.equal(result.status, "fired", `${context}: expected firing`);
      marking = result.marking;
      coverage.add(attempt);
      const observation = scenario.observation({
        transition: attempt,
        before,
        after: marking,
        binding,
      });
      if (observation !== undefined) coverage.add(observation);
    } else {
      const reason = enabled ? "invalid-binding" : "disabled";
      assert.deepEqual(
        result,
        { status: "rejected", reason },
        `${context}: rejection differs`,
      );
      coverage.add(reason);
    }
    assert.deepEqual(
      marking.snapshot(),
      itfMarking(state.marking, places),
      `${context}: resulting marking differs`,
    );
  }
  return states.length - 1;
}

function verifyScenario(scenario: ReplayScenario): void {
  const net = new PetriNet(scenario.definition);
  const model = fileURLToPath(
    new URL(`./${scenario.model}.qnt`, import.meta.url),
  );
  const directory = mkdtempSync(join(tmpdir(), "getriebe-petri-"));
  try {
    execFileSync("quint", ["typecheck", model], { stdio: "inherit" });
    execFileSync(
      "quint",
      [
        "run",
        model,
        "--backend=rust",
        `--max-samples=${scenario.samples}`,
        `--max-steps=${scenario.steps}`,
        "--seed=42",
        `--n-traces=${scenario.traces}`,
        "--verbosity=2",
        `--out-itf=${join(directory, "trace_{seq}.itf.json")}`,
      ],
      { stdio: "inherit" },
    );
    const files = readdirSync(directory)
      .filter((file) => file.endsWith(".itf.json"))
      .sort();
    assert.equal(
      files.length,
      scenario.traces,
      `${scenario.model}: trace count differs`,
    );
    const coverage = new Set<string>();
    let attempts = 0;
    for (const file of files) {
      const trace: unknown = JSON.parse(
        readFileSync(join(directory, file), "utf8"),
      );
      attempts += replay(scenario, net, file, trace, coverage);
    }
    assert.deepEqual(
      coverage,
      new Set(scenario.coverage),
      `${scenario.model}: replayed coverage differs`,
    );
    console.log(
      `${scenario.model}: replayed ${attempts} TypeScript firing attempts across ${files.length} Quint traces.`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const expectedVersion = "0.35.0";
const version = execFileSync("quint", ["--version"], {
  encoding: "utf8",
}).trim();
assert.equal(
  version,
  expectedVersion,
  `Use Quint ${expectedVersion} for this evidence run`,
);
for (const scenario of scenarios) verifyScenario(scenario);
