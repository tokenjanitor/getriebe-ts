import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const version = execFileSync("quint", ["--version"], {
  encoding: "utf8",
}).trim();
assert.equal(
  version,
  "0.35.0",
  "Use Quint 0.35.0 for the Sub-Process evidence run",
);
console.log(`Quint ${version}`);

const model = "verification/embedded_subprocess.qnt";
const tests = "verification/embedded_subprocess_test.qnt";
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
    "--verbosity=2",
  ],
  { stdio: "inherit" },
);
