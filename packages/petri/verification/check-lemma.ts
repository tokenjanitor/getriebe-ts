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
const targets = [
  { file: "token-allocation.ts", verified: 2 },
  { file: "firing-tokens.ts", verified: 3 },
];
try {
  writeFileSync(
    config,
    JSON.stringify({
      "proof-dir": relative(packageDirectory, directory),
      "run-log": false,
    }),
  );
  for (const { file, verified } of targets) {
    const target = join(packageDirectory, "src", file);
    const output = execFileSync(
      "lsc",
      ["check", "--backend=dafny", `--config=${config}`, target],
      { encoding: "utf8" },
    );
    console.log(output.trimEnd());
    const summary = `Dafny program verifier finished with ${verified} verified, 0 errors`;
    assert.ok(
      output.split(/\r?\n/).includes(summary),
      `Expected Dafny to verify all ${verified} items in ${file}`,
    );
  }
} finally {
  rmSync(config, { force: true });
  rmSync(directory, { recursive: true, force: true });
}
