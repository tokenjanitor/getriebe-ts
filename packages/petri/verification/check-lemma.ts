import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const expectedDafnyVersion = "4.11.0";
const dafny = spawnSync("dafny", ["--version"], {
  encoding: "utf8",
});
assert.equal(
  dafny.status,
  0,
  `Install Dafny ${expectedDafnyVersion} and put it on PATH`,
);
assert.equal(
  dafny.stdout.trim(),
  expectedDafnyVersion,
  `Use Dafny ${expectedDafnyVersion} for the token allocation proof`,
);

const packageDirectory = fileURLToPath(new URL("../", import.meta.url));
const directory = mkdtempSync(
  join(packageDirectory, "node_modules", ".lemma-"),
);
const config = join(packageDirectory, `${basename(directory)}.json`);
const target = fileURLToPath(
  new URL("../src/token-allocation.ts", import.meta.url),
);
try {
  writeFileSync(
    config,
    JSON.stringify({
      "proof-dir": relative(packageDirectory, directory),
      "run-log": false,
    }),
  );
  const output = execFileSync(
    "lsc",
    ["check", "--backend=dafny", `--config=${config}`, target],
    { encoding: "utf8" },
  );
  assert.match(
    output,
    /^Dafny program verifier finished with 2 verified, 0 errors\r?$/m,
  );
  console.log(output.trimEnd());
} finally {
  rmSync(config, { force: true });
  rmSync(directory, { recursive: true, force: true });
}
