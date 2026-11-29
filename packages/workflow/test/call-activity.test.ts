import assert from "node:assert/strict";
import type { ProcessData } from "@getriebe/process-values";
import {
  splitCalledElementId,
  Workflow,
  type WorkflowDefinition,
  type WorkflowInstance,
} from "@getriebe/workflow";
import { test } from "vitest";

const nodes = [
  { id: "Start", kind: "start" },
  { id: "Check", kind: "userTask", requiredInputs: ["amount"] },
  { id: "End", kind: "end" },
] as const;

const finish = { id: "Finish", source: "Check", target: "End" };

const target = {
  id: "review-v1",
  fields: { amount: "boolean", approved: "boolean" },
  nodes,
  flows: [{ id: "Begin", source: "Start", target: "Check" }, finish],
} satisfies WorkflowDefinition;

const caller = {
  id: "caller-v1",
  fields: { amount: "boolean", childInput: "boolean", result: "boolean" },
  nodes: [
    nodes[0],
    {
      id: "CallReview",
      kind: "callActivity",
      target,
      inputs: [{ source: "childInput", target: "amount", kind: "boolean" }],
      outputs: [{ source: "approved", target: "result", kind: "boolean" }],
    },
    { ...nodes[1], requiredInputs: ["result"] },
    nodes[2],
  ],
  flows: [
    { id: "Begin", source: "Start", target: "CallReview" },
    { id: "Return", source: "CallReview", target: "Check" },
    finish,
  ],
} satisfies WorkflowDefinition;

const rootData = {
  amount: { kind: "boolean", value: false },
  childInput: { kind: "boolean", value: true },
} satisfies ProcessData;

function wait(
  workflow: Workflow,
  instance: WorkflowInstance,
  data: ProcessData,
) {
  for (;;) {
    const next = workflow.advance(instance, data);
    if (next.instance === instance) return instance;
    assert.equal(next.callReturn, undefined);
    instance = next.instance;
  }
}

test("runs a pinned target in its own scope and returns its output once", () => {
  const first = new Workflow(caller);
  const waiting = wait(first, first.start(), rootData);
  const [review] = waiting.activities;
  const [scope] = waiting.scopeExecutions;
  assert.ok(review && scope);
  assert.equal(waiting.activities.length, 1);
  assert.equal(review.scopeExecutionId, scope.id);
  assert.deepEqual(splitCalledElementId(review.nodeId), {
    callId: "CallReview",
    elementId: "Check",
  });
  assert.equal(scope.targetVersionId, "review-v1");
  assert.deepEqual(scope.data, { amount: rootData.childInput });

  const workflow = new Workflow(caller);
  const restored = workflow.restore(waiting.snapshot());
  assert.deepEqual(restored.scopeExecutions, waiting.scopeExecutions);
  const completing = workflow.completeActivity(restored, review.id).instance;
  const reviewed = workflow.writeScopeData(completing, scope.id, {
    approved: { kind: "boolean", value: false },
  });
  const ended = workflow.advance(reviewed, rootData);
  const returned = workflow.advance(ended.instance, rootData);
  assert.deepEqual(returned.callReturn, {
    nodeId: "CallReview",
    executionId: scope.id,
    targetVersionId: "review-v1",
  });
  const result = {
    result: { kind: "boolean", value: false },
  } satisfies ProcessData;
  assert.deepEqual(returned.dataUpdates, result);
  assert.deepEqual(returned.instance.scopeExecutions, []);
  const next = workflow.advance(returned.instance, {
    ...rootData,
    ...returned.dataUpdates,
  });
  assert.equal(next.activatedActivity?.nodeId, "Check");
  assert.equal(next.callReturn, undefined);
});

test("preserves the waiting call when a required output is absent", () => {
  const workflow = new Workflow(caller);
  const waiting = wait(workflow, workflow.start(), rootData);
  const [review] = waiting.activities;
  assert.ok(review?.scopeExecutionId);
  assert.throws(() =>
    workflow.writeScopeData(waiting, review.scopeExecutionId ?? "", {
      approved: { kind: "string", value: "wrong" },
    }),
  );
  const completed = workflow.completeActivity(waiting, review.id).instance;
  const ended = workflow.advance(completed, rootData);
  const failed = workflow.advance(ended.instance, rootData);
  assert.equal(failed.instance.status, "failed");
  assert.equal(failed.instance.failure?.code, "invalid-call-output");
  assert.equal(failed.callReturn, undefined);
  assert.equal(failed.dataUpdates, undefined);
  assert.deepEqual(failed.instance.activities, []);
  assert.deepEqual(
    workflow.restore(failed.instance.snapshot()).failure,
    failed.instance.failure,
  );
});
