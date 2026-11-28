import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const version = execFileSync("quint", ["--version"], {
  encoding: "utf8",
}).trim();
assert.equal(
  version,
  "0.35.0",
  "Use Quint 0.35.0 for the deadline evidence run",
);
console.log(`Quint ${version}`);

const model = "verification/deadline.qnt";
const tests = "verification/deadline_test.qnt";
execFileSync("quint", ["typecheck", tests], { stdio: "inherit" });
execFileSync("quint", ["test", tests], { stdio: "inherit" });
execFileSync(
  "quint",
  [
    "run",
    model,
    "--backend=rust",
    "--max-samples=1000",
    "--max-steps=24",
    "--seed=42",
    "--verbosity=1",
  ],
  { stdio: "inherit" },
);
