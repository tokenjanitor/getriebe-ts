import assert from "node:assert/strict";
import { decodeProcessValue } from "@getriebe/process-values";
import {
  EXPRESSION_SCRIPT_FORMAT,
  Workflow,
  type WorkflowDefinition,
  WorkflowDefinitionError,
  type WorkflowScriptTask,
} from "@getriebe/workflow";
import { test } from "vitest";

const script: WorkflowScriptTask & {
  readonly id: string;
  readonly kind: "scriptTask";
} = {
  id: "evaluateVotes",
  kind: "scriptTask",
  scriptFormat: EXPRESSION_SCRIPT_FORMAT,
  script: "all(reviewVotes)",
  inputs: [{ name: "reviewVotes", kind: "boolean-list", source: "votes" }],
  outputs: [{ name: "approval", kind: "boolean", target: "approved" }],
};

function definition(task = script): WorkflowDefinition {
  return {
    id: "voteScript",
    fields: { votes: "boolean-list", approved: "boolean" },
    nodes: [
      { id: "started", kind: "start" },
      task,
      { id: "readApproval", kind: "userTask", requiredInputs: ["approved"] },
      { id: "finished", kind: "end" },
    ],
    flows: [
      { id: "evaluate", source: "started", target: task.id },
      { id: "read", source: task.id, target: "readApproval" },
      { id: "finish", source: "readApproval", target: "finished" },
    ],
  };
}

const workflow = new Workflow(definition());

test.each([
  [[true, true], true],
  [[true, false], false],
] as const)(
  "writes the typed result for %j before the next task",
  (votes, approved) => {
    const data = { votes: decodeProcessValue("boolean-list", votes) };
    const before = workflow.advance(workflow.start(), data).instance.snapshot();
    const outcome = workflow.advance(workflow.restore(before), data);
    assert.equal(outcome.script?.nodeId, "evaluateVotes");
    assert.ok(outcome.script.executionId);
    assert.deepEqual(outcome.dataUpdates, {
      approved: decodeProcessValue("boolean", approved),
    });
    const replayed = workflow.advance(workflow.restore(before), data);
    assert.deepEqual(replayed.script, outcome.script);
    assert.deepEqual(replayed.dataUpdates, outcome.dataUpdates);

    const restored = workflow.restore(outcome.instance.snapshot());
    const next = workflow.advance(restored, {
      ...data,
      ...outcome.dataUpdates,
    });
    assert.equal(next.script, undefined);
    assert.deepEqual(
      next.instance.activities.map(({ nodeId }) => nodeId),
      ["readApproval"],
    );
  },
);

test("retains a script failure and emits no output or continuation", () => {
  const before = workflow.advance(workflow.start()).instance;
  const failed = workflow.advance(before);
  assert.deepEqual(failed.instance.failure, {
    code: "script-task-error",
    nodeId: "evaluateVotes",
    message: "Expected a boolean-list value for script input reviewVotes",
  });
  assert.deepEqual(failed.instance.activities, []);
  assert.equal(failed.dataUpdates, undefined);
  assert.equal(failed.script, undefined);
  const restored = workflow.restore(failed.instance.snapshot());
  assert.deepEqual(restored.failure, failed.instance.failure);
  assert.equal(workflow.advance(restored).instance, restored);
});

test.each([
  { script: "all(votes)" },
  { script: "reviewVotes" },
  { scriptFormat: "text/javascript" },
  {
    inputs: [
      {
        name: "reviewVotes",
        kind: "boolean-list" as const,
        source: "approved",
      },
    ],
  },
  {
    outputs: [
      { name: "approval", kind: "boolean" as const, target: "votes" },
    ] as const,
  },
])("rejects an invalid programmatic Script Task (%j)", (change) => {
  assert.throws(
    () => new Workflow(definition({ ...script, ...change })),
    (error) =>
      error instanceof WorkflowDefinitionError &&
      error.code === "invalid-activity" &&
      error.elementId === "evaluateVotes",
  );
});
