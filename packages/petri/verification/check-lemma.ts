import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const version = "0.6.12";
const dafnyVersion = execFileSync("dafny", ["--version"], {
  encoding: "utf8",
}).trim();
assert.equal(dafnyVersion, "4.11.0");
const directory = mkdtempSync(join(tmpdir(), "getriebe-lemma-"));
try {
  const target = join(directory, "token-allocation.ts");
  copyFileSync(new URL("../src/token-allocation.ts", import.meta.url), target);
  const args = ["check", "--backend=dafny", target];
  const local = process.env.LEMMASCRIPT_BIN;
  let output: string;
  if (local === undefined) {
    output = execFileSync(
      "pnpm",
      ["dlx", `--package=lemmascript@${version}`, "lsc", ...args],
      { encoding: "utf8" },
    );
  } else {
    const tool = realpathSync(local);
    const metadataPath = resolve(dirname(tool), "../../package.json");
    const metadata: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
    assert.ok(
      metadata !== null &&
        typeof metadata === "object" &&
        "name" in metadata &&
        "version" in metadata,
    );
    assert.equal(metadata.name, "lemmascript");
    assert.equal(metadata.version, version);
    output = execFileSync(tool, args, { encoding: "utf8" });
  }
  assert.match(output, /2 verified, 0 errors/);
  console.log(output.trimEnd());
} finally {
  rmSync(directory, { recursive: true, force: true });
}
