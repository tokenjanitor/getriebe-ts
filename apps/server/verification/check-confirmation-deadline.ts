import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const version = execFileSync("quint", ["--version"], {
  encoding: "utf8",
}).trim();
assert.equal(
  version,
  "0.35.0",
  "Use Quint 0.35.0 for the confirmation deadline evidence run",
);
console.log(`Quint ${version}`);

const model = "verification/confirmation_deadline.qnt";
const tests = "verification/confirmation_deadline_test.qnt";
execFileSync("quint", ["typecheck", tests], { stdio: "inherit" });
execFileSync("quint", ["test", tests], { stdio: "inherit" });
execFileSync(
  "quint",
  [
    "run",
    model,
    "--backend=rust",
    "--max-samples=10000",
    "--max-steps=20",
    "--seed=0x20261129",
    "--verbosity=1",
    "--invariants",
    "oneExit",
    "oneActivation",
    "closedWork",
    "resultRequiresService",
  ],
  { stdio: "inherit" },
);
