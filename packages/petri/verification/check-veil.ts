import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Marking, PetriNet } from "@getriebe/petri";

const pin = "b1128cc5e0df337443b268e3c78dd2aaabf2706e";
const checkout = process.env.VEIL_CHECKOUT;
assert.ok(checkout, "Set VEIL_CHECKOUT to a locally built checkout of Veil");
assert.equal(
  execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim(),
  pin,
);

const nativeLibrary = resolve(
  checkout,
  process.env.VEIL_CVC5_LIBRARY ??
    `.lake/packages/cvc5/.lake/build/lib/libcvc5_cvc5.${process.platform === "darwin" ? "dylib" : "so"}`,
);
assert.ok(
  existsSync(nativeLibrary),
  "Build Veil and set VEIL_CVC5_LIBRARY if its native cvc5 library is elsewhere",
);

const source = readFileSync(
  new URL("./veil/Firing.lean", import.meta.url),
  "utf8",
);
const end = "\nend Firing";
assert.ok(source.trimEnd().endsWith(end));
const model = source.trimEnd().slice(0, -end.length);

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

function projection(marking: Marking): string {
  assert.ok(marking.nextTokenId > 0 && marking.nextTokenId <= 4);
  const issued = Array.from(
    { length: marking.nextTokenId },
    (_, token) => token,
  );
  const input = marking.tokens("input");
  const output = marking.tokens("output");
  const retired = issued.filter(
    (token) => !input.includes(token) && !output.includes(token),
  );
  const names = issued.map((id) => `t${id}`);
  const distinct = names.flatMap((name, index) =>
    names.slice(index + 1).map((other) => `${name} ≠ ${other}`),
  );
  const membership = (relation: string, ids: readonly number[]): string => {
    const alternatives = ids.map((id) => `T = t${id}`).join(" ∨ ") || "False";
    return `(∀ T, ${relation} T ↔ (${alternatives}))`;
  };
  return `assert (∃ ${names.join(" ")}, ${[
    ...distinct,
    membership("issued", issued),
    membership("input", input),
    membership("output", output),
    membership("retired", retired),
    "¬ reused",
  ].join(" ∧ ")})`;
}

function trace(
  name: string,
  actions: readonly ("fire" | "drain" | "reject")[],
): string {
  let marking = net.initialMarking([{ place: "input", count: 2 }]);
  const steps = [projection(marking)];
  for (const action of actions) {
    const result = net.fire(marking, action === "reject" ? "fire" : action);
    if (action === "reject") {
      assert.deepEqual(result, { status: "rejected", reason: "disabled" });
    } else {
      assert.equal(result.status, "fired");
      marking = result.marking;
    }
    steps.push(action, projection(marking));
  }
  return `sat trace [${name}] {\n${steps.map((step) => `  ${step}`).join("\n")}\n}`;
}

const queries = [
  trace("interleaved_drain", ["fire", "drain", "fire", "drain", "reject"]),
  trace("batch_drain", ["fire", "fire", "reject", "drain", "drain"]),
];
const dir = mkdtempSync(join(tmpdir(), "getriebe-veil-"));
try {
  const file = join(dir, "ImplementationProjection.lean");
  writeFileSync(file, `${model}\n\n${queries.join("\n\n")}\n${end}\n`);
  const output = execFileSync(
    "lake",
    ["env", "lean", `--load-dynlib=${nativeLibrary}`, file],
    { cwd: checkout, encoding: "utf8" },
  );
  assert.match(output, /No violation \(explored [0-9]+ states\)/);
  assert.equal(output.match(/Satisfying trace found/g)?.length, queries.length);
  assert.doesNotMatch(output, /❌|⚠|warning:/i);
  console.log(output.trimEnd());
  console.log(
    `Veil accepted ${queries.length} projected TypeScript firing traces.`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
