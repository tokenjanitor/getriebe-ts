import assert from "node:assert/strict";
import {
  Workflow,
  type WorkflowDefinition,
  WorkflowDefinitionError,
} from "@getriebe/workflow";
import { test } from "vitest";

const definition = {
  id: "document-intake",
  nodes: [
    { id: "begin", kind: "start" },
    { id: "prepare", kind: "step" },
    { id: "record", kind: "step" },
    { id: "registered", kind: "end" },
  ],
  flows: [
    { id: "incoming", source: "begin", target: "prepare" },
    { id: "prepared", source: "prepare", target: "record" },
    { id: "recorded", source: "record", target: "registered" },
  ],
} satisfies WorkflowDefinition;

test("runs an embedded sequence to a specifically identified end", () => {
  const workflow = new Workflow(definition);
  const initial = workflow.start();
  assert.equal(initial.status, "running");
  assert.deepEqual(initial.reachedEnds, []);

  let instance = initial;
  for (const id of ["begin", "prepare", "record"]) {
    const next = workflow.advance(instance);
    assert.equal(next.executedNodeId, id);
    assert.equal(next.instance.status, "running");
    assert.deepEqual(next.instance.reachedEnds, []);
    instance = next.instance;
  }
  const end = workflow.advance(instance);
  assert.equal(end.executedNodeId, "registered");
  assert.equal(end.instance.status, "completed");
  assert.deepEqual(end.instance.reachedEnds, ["registered"]);
  assert.equal(end.instance.failure, undefined);
  assert.deepEqual(workflow.advance(end.instance), { instance: end.instance });
  assert.equal(workflow.advance(initial).executedNodeId, "begin");
});

test("continues from a persisted snapshot using a fresh compiled definition", () => {
  const workflow = new Workflow(definition);
  const started = workflow.advance(workflow.start()).instance;
  const afterPrepare = workflow.advance(started).instance;
  const snapshot = afterPrepare.snapshot();
  const restarted = new Workflow(definition);
  const restored = restarted.restore(snapshot);
  assert.throws(() => workflow.advance(restored), /different workflow/);
  assert.equal(restored.snapshot(), snapshot);
  const record = restarted.advance(restored);
  assert.equal(record.executedNodeId, "record");
  const completed = restarted.advance(record.instance).instance;
  assert.equal(restarted.restore(completed.snapshot()).status, "completed");
  assert.deepEqual(restarted.restore(completed.snapshot()).reachedEnds, [
    "registered",
  ]);

  const changed = new Workflow({
    ...definition,
    flows: [
      { id: "incoming", source: "begin", target: "record" },
      { id: "prepared", source: "record", target: "prepare" },
      { id: "recorded", source: "prepare", target: "registered" },
    ],
  });
  assert.throws(
    () => changed.restore(snapshot),
    /does not match the definition/,
  );
});

test("reports incomplete or disconnected models with an actionable code", () => {
  assert.throws(
    () => new Workflow({ ...definition, flows: definition.flows.slice(0, 2) }),
    (error) =>
      error instanceof WorkflowDefinitionError &&
      error.code === "invalid-connections" &&
      error.elementId === "record",
  );
  assert.throws(
    () =>
      new Workflow({
        ...definition,
        nodes: [...definition.nodes, { id: "cycle", kind: "step" }],
        flows: [
          ...definition.flows,
          { id: "cycle-flow", source: "cycle", target: "cycle" },
        ],
      }),
    (error) =>
      error instanceof WorkflowDefinitionError &&
      error.code === "disconnected" &&
      error.elementId === "cycle",
  );
  assert.throws(
    () =>
      new Workflow({
        ...definition,
        flows: [
          ...definition.flows,
          { id: "broken", source: "unknown", target: "begin" },
        ],
      }),
    (error) =>
      error instanceof WorkflowDefinitionError &&
      error.code === "unknown-node" &&
      error.elementId === "broken",
  );
});

test("rejects a missing completion event in persisted completed state", () => {
  const workflow = new Workflow(definition);
  let instance = workflow.start();
  while (instance.status === "running")
    instance = workflow.advance(instance).instance;
  const modified: unknown = JSON.parse(instance.snapshot());
  assert.ok(
    modified !== null &&
      typeof modified === "object" &&
      "reachedEnds" in modified,
  );
  modified.reachedEnds = [];
  assert.throws(
    () => workflow.restore(JSON.stringify(modified)),
    /progress does not match/,
  );
});

test("preserves progress when the firing kernel cannot allocate another ID", () => {
  const workflow = new Workflow(definition);
  const exhausted: unknown = JSON.parse(workflow.start().snapshot());
  assert.ok(
    exhausted !== null &&
      typeof exhausted === "object" &&
      "marking" in exhausted,
  );
  const marking = exhausted.marking;
  assert.ok(
    marking !== null && typeof marking === "object" && "nextTokenId" in marking,
  );
  marking.nextTokenId = Number.MAX_SAFE_INTEGER;

  const instance = workflow.restore(JSON.stringify(exhausted));
  const before = instance.snapshot();
  const result = workflow.advance(instance);
  assert.equal(result.executedNodeId, undefined);
  assert.equal(result.instance.status, "failed");
  assert.deepEqual(result.instance.failure, {
    code: "firing-rejected",
    nodeId: "begin",
  });
  assert.deepEqual(result.instance.reachedEnds, []);
  assert.equal(instance.snapshot(), before);
  assert.deepEqual(workflow.advance(result.instance), {
    instance: result.instance,
  });
});
