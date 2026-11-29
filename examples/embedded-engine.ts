import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workflow, type WorkflowDefinition } from "@getriebe/workflow";

const definition: WorkflowDefinition = {
  id: "register-document",
  nodes: [
    { id: "start", kind: "start" },
    { id: "review", kind: "userTask" },
    { id: "registered", kind: "end" },
  ],
  flows: [
    { id: "begin", source: "start", target: "review" },
    { id: "finish", source: "review", target: "registered" },
  ],
};

const before = new Workflow(definition);
const started = before.advance(before.start()).instance;
const waiting = before.advance(started);
const occurrence = waiting.activatedActivity;
assert.ok(occurrence && occurrence.kind === "userTask");
console.log("Waiting for", occurrence.nodeId);

const directory = await mkdtemp(join(tmpdir(), "getriebe-engine-"));
const file = join(directory, "snapshot.json");
try {
  await writeFile(file, waiting.instance.snapshot());

  const after = new Workflow(definition);
  const restored = after.restore(await readFile(file, "utf8"));
  assert.equal(restored.activities[0]?.id, occurrence.id);

  // The embedding application has recorded the reviewer's decision.
  const resumed = after.completeActivity(restored, occurrence.id).instance;
  const result = after.advance(resumed).instance;
  assert.equal(result.status, "completed");
  assert.deepEqual(result.reachedEnds, ["registered"]);
  console.log("Reached", result.reachedEnds.join(", "));
} finally {
  await rm(file, { force: true });
  await rmdir(directory);
}
