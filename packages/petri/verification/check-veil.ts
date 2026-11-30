import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Marking, PetriNet } from "@getriebe/petri";

type Action = "fire" | "drain" | "reject";

interface Observation {
  readonly nextId: number;
  readonly input: readonly number[];
  readonly output: readonly number[];
}

interface Trace {
  readonly actions: readonly Action[];
  readonly states: readonly Observation[];
}

const project = fileURLToPath(new URL("./veil/", import.meta.url));
const model = join(project, "Firing.lean");
const nativeLibrary = join(
  project,
  ".lake/packages/cvc5/.lake/build/lib",
  process.platform === "darwin" ? "libcvc5_cvc5.dylib" : "libcvc5_cvc5.so",
);

const net = new PetriNet({
  places: ["input", "output"],
  transitions: [
    {
      id: "fire",
      inputs: [{ place: "input" }],
      outputs: [{ place: "output" }],
    },
    { id: "drain", inputs: [{ place: "output" }], outputs: [] },
  ],
});

function observe(marking: Marking): Observation {
  return {
    nextId: marking.nextTokenId,
    input: marking.tokens("input"),
    output: marking.tokens("output"),
  };
}

function recordTrace(input: number, actions: readonly Action[]): Trace {
  let marking = net.initialMarking([{ place: "input", count: input }]);
  const states = [observe(marking)];
  for (const action of actions) {
    const result = net.fire(marking, action === "reject" ? "fire" : action);
    if (action === "reject") {
      assert.deepEqual(result, { status: "rejected", reason: "disabled" });
    } else {
      assert.equal(result.status, "fired");
      marking = result.marking;
    }
    states.push(observe(marking));
  }
  return { actions, states };
}

function distinct(names: readonly string[]): readonly string[] {
  return names.flatMap((name, index) =>
    names.slice(index + 1).map((other) => `${name} ≠ ${other}`),
  );
}

function projection(
  state: Observation,
  identity: "shared" | "per-state",
): string {
  const issued = Array.from({ length: state.nextId }, (_, token) => token);
  const retired = issued.filter(
    (token) => !state.input.includes(token) && !state.output.includes(token),
  );
  const name = (token: number) =>
    identity === "shared" ? `replayToken${token}` : `localToken${token}`;
  const membership = (relation: string, ids: readonly number[]): string => {
    const alternatives =
      ids.map((id) => `T = ${name(id)}`).join(" ∨ ") || "False";
    return `(∀ T, ${relation} T ↔ (${alternatives}))`;
  };
  const constraints = [
    membership("issued", issued),
    membership("input", state.input),
    membership("output", state.output),
    membership("retired", retired),
    "¬ reused",
  ];
  if (identity === "shared") return `assert (${constraints.join(" ∧ ")})`;
  const names = issued.map(name);
  return `assert (∃ ${names.join(" ")}, ${[...distinct(names), ...constraints].join(" ∧ ")})`;
}

function renderTrace(
  name: string,
  trace: Trace,
  expected: "sat" | "unsat",
  identity: "shared" | "per-state",
  names: readonly string[],
): string {
  const lines =
    identity === "shared" ? [`assert (${distinct(names).join(" ∧ ")})`] : [];
  for (const [step, state] of trace.states.entries()) {
    const action = trace.actions[step - 1];
    if (action !== undefined) lines.push(action);
    lines.push(projection(state, identity));
  }
  return `${expected} trace [${name}] {\n${lines.map((line) => `  ${line}`).join("\n")}\n}`;
}

function runLean(file: string): string {
  const output = execFileSync(
    "lake",
    ["env", "lean", `--load-dynlib=${nativeLibrary}`, file],
    { cwd: project, encoding: "utf8" },
  );
  console.log(output.trimEnd());
  assert.doesNotMatch(output, /❌|⚠|warning:/i);
  return output;
}

const interleaved = recordTrace(3, [
  "fire",
  "drain",
  "fire",
  "drain",
  "fire",
  "drain",
  "reject",
]);
const batch = recordTrace(2, ["fire", "fire", "reject", "drain", "drain"]);
const [initial, fired, drained, refired] = interleaved.states;
assert.ok(initial && fired && drained && refired);
const [oldOutput] = fired.output;
assert.ok(oldOutput !== undefined && drained.output.length === 0);
assert.ok(refired.output.length === 1 && !refired.output.includes(oldOutput));

const reused: Trace = {
  actions: interleaved.actions.slice(0, 3),
  states: [initial, fired, drained, { ...refired, output: [oldOutput] }],
};

const issuedCount = Math.max(
  ...interleaved.states.map((state) => state.nextId),
  ...batch.states.map((state) => state.nextId),
);
const names = Array.from(
  { length: issuedCount },
  (_, id) => `replayToken${id}`,
);
const declarations = names.map(
  (name) => `immutable individual ${name} : token`,
);
const queries = [
  renderTrace("interleaved_drain", interleaved, "sat", "shared", names),
  renderTrace("batch_drain", batch, "sat", "shared", names),
  renderTrace("reuse_per_state", reused, "sat", "per-state", names),
  renderTrace("reuse_shared", reused, "unsat", "shared", names),
];

const source = readFileSync(model, "utf8");
const stateStart = source.indexOf("#gen_state");
const checksStart = source.indexOf("#model_check");
assert.ok(stateStart >= 0 && checksStart > stateStart);
const traceSource = [
  source.slice(0, stateStart).trimEnd(),
  declarations.join("\n"),
  source.slice(stateStart, checksStart).trimEnd(),
  "set_option veil.violationIsError true",
  ...queries,
  "end Firing",
].join("\n\n");

execFileSync("lake", ["build", "Veil"], { cwd: project, stdio: "inherit" });
assert.match(runLean(model), /No violation \(explored [0-9]+ states\)/);

const directory = mkdtempSync(join(tmpdir(), "getriebe-veil-"));
try {
  const file = join(directory, "ImplementationProjection.lean");
  writeFileSync(file, traceSource);
  const output = runLean(file);
  assert.equal(output.match(/Satisfying trace found/g)?.length, 3);
  console.log(
    "Veil accepted both runtime traces and rejected retired-token reuse under shared identities.",
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
