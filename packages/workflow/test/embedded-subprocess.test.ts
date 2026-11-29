import assert from "node:assert/strict";
import {
  Workflow,
  WorkflowActivityError,
  type WorkflowDefinition,
  type WorkflowInstance,
} from "@getriebe/workflow";
import { test } from "vitest";

const definition = {
  id: "parallelEnds",
  nodes: [
    { id: "submitted", kind: "start" },
    {
      id: "reviewRound",
      kind: "subProcess",
      scope: {
        nodes: [
          { id: "roundStarted", kind: "start" },
          { id: "splitReviews", kind: "and" },
          { id: "checkBudget", kind: "userTask" },
          { id: "checkPurchasing", kind: "userTask" },
          { id: "budgetChecked", kind: "end" },
          { id: "purchasingChecked", kind: "end" },
        ],
        flows: [
          {
            id: "divideReview",
            source: "roundStarted",
            target: "splitReviews",
          },
          { id: "startBudget", source: "splitReviews", target: "checkBudget" },
          {
            id: "startPurchasing",
            source: "splitReviews",
            target: "checkPurchasing",
          },
          {
            id: "finishBudget",
            source: "checkBudget",
            target: "budgetChecked",
          },
          {
            id: "finishPurchasing",
            source: "checkPurchasing",
            target: "purchasingChecked",
          },
        ],
      },
    },
    { id: "reviewResult", kind: "userTask" },
    { id: "done", kind: "end" },
  ],
  flows: [
    { id: "startRound", source: "submitted", target: "reviewRound" },
    { id: "showResult", source: "reviewRound", target: "reviewResult" },
    { id: "finishReview", source: "reviewResult", target: "done" },
  ],
} satisfies WorkflowDefinition;

function advanceUntilStable(
  workflow: Workflow,
  instance: WorkflowInstance,
  data?: Parameters<Workflow["advance"]>[1],
) {
  const executed: string[] = [];
  for (;;) {
    const next = workflow.advance(instance, data);
    if (next.executedNodeId !== undefined) executed.push(next.executedNodeId);
    if (next.instance === instance) return { instance, executed };
    instance = next.instance;
  }
}

for (const [first, second, firstEnd, secondEnd] of [
  ["checkBudget", "checkPurchasing", "budgetChecked", "purchasingChecked"],
  ["checkPurchasing", "checkBudget", "purchasingChecked", "budgetChecked"],
] as const) {
  test(`waits for both internal paths when ${first} completes first`, () => {
    const workflow = new Workflow(definition);
    const waiting = advanceUntilStable(workflow, workflow.start()).instance;
    const firstTask = waiting.activities.find(({ nodeId }) => nodeId === first);
    const secondTask = waiting.activities.find(
      ({ nodeId }) => nodeId === second,
    );
    assert.ok(firstTask);
    assert.ok(secondTask);
    assert.equal(waiting.activities.length, 2);

    const partial = advanceUntilStable(
      workflow,
      workflow.completeActivity(waiting, firstTask.id).instance,
    );
    assert.deepEqual(partial.executed, [firstEnd]);
    assert.deepEqual(partial.instance.activities, [secondTask]);
    assert.deepEqual(partial.instance.reachedEnds, []);
    assert.equal(partial.instance.status, "running");
    assert.throws(
      () => workflow.completeActivity(partial.instance, firstTask.id),
      WorkflowActivityError,
    );

    const ready = advanceUntilStable(
      workflow,
      workflow.completeActivity(partial.instance, secondTask.id).instance,
    );
    assert.deepEqual(ready.executed, [secondEnd, "reviewRound"]);
    assert.deepEqual(
      ready.instance.activities.map(({ nodeId }) => nodeId),
      ["reviewResult"],
    );
    const [result] = ready.instance.activities;
    assert.ok(result);
    const completed = advanceUntilStable(
      workflow,
      workflow.completeActivity(ready.instance, result.id).instance,
    );
    assert.equal(completed.instance.status, "completed");
    assert.deepEqual(completed.instance.reachedEnds, ["done"]);
    assert.deepEqual(completed.instance.activities, []);
  });
}

test("holds independent sibling scope data across snapshot restore", () => {
  function child(id: string) {
    const field = `note${id}`;
    return {
      id,
      kind: "subProcess",
      scope: {
        fields: { [field]: "string" },
        nodes: [
          { id: `start${id}`, kind: "start" },
          {
            id: `task${id}`,
            kind: "userTask",
            requiredInputs: ["shared", field],
          },
          { id: `end${id}`, kind: "end" },
        ],
        flows: [
          { id: `startTask${id}`, source: `start${id}`, target: `task${id}` },
          { id: `endTask${id}`, source: `task${id}`, target: `end${id}` },
        ],
      },
    } satisfies WorkflowDefinition["nodes"][number];
  }
  const definition = {
    id: "siblings",
    fields: { shared: "string" },
    nodes: [
      { id: "start", kind: "start" },
      { id: "split", kind: "and" },
      child("A"),
      child("B"),
      { id: "join", kind: "and" },
      { id: "end", kind: "end" },
    ],
    flows: [
      { id: "begin", source: "start", target: "split" },
      { id: "enterA", source: "split", target: "A" },
      { id: "enterB", source: "split", target: "B" },
      { id: "closeA", source: "A", target: "join" },
      { id: "closeB", source: "B", target: "join" },
      { id: "finish", source: "join", target: "end" },
    ],
  } satisfies WorkflowDefinition;
  const text = (value: string) => ({ kind: "string", value }) as const;
  const supplied = { shared: text("root"), noteB: text("foreign") };
  const workflow = new Workflow(definition);
  const waiting = advanceUntilStable(
    workflow,
    workflow.start(),
    supplied,
  ).instance;
  assert.deepEqual(waiting.activities, []);
  const a = waiting.scopeExecutions.find(({ nodeId }) => nodeId === "A");
  const b = waiting.scopeExecutions.find(({ nodeId }) => nodeId === "B");
  assert.ok(a);
  assert.ok(b);
  assert.throws(
    () =>
      workflow.writeScopeData(waiting, a.id, { noteB: text("wrong scope") }),
    /Invalid Sub-Process field/,
  );
  assert.throws(
    () =>
      workflow.writeScopeData(waiting, a.id, {
        noteA: { kind: "boolean", value: true },
      }),
    /Invalid Sub-Process field/,
  );
  const withA = workflow.writeScopeData(waiting, a.id, { noteA: text("A") });
  const opening = advanceUntilStable(workflow, withA, supplied).instance;
  assert.deepEqual(
    opening.activities.map(({ scopeExecutionId }) => scopeExecutionId),
    [a.id],
  );
  const both = workflow.writeScopeData(opening, b.id, { noteB: text("B") });
  const restarted = new Workflow(definition);
  const restored = advanceUntilStable(
    restarted,
    restarted.restore(both.snapshot()),
    supplied,
  ).instance;
  assert.deepEqual(
    restored.scopeExecutions.map(({ id, data }) => [id, data]),
    [
      [a.id, { noteA: text("A") }],
      [b.id, { noteB: text("B") }],
    ],
  );
  const taskA = restored.activities.find(
    ({ scopeExecutionId }) => scopeExecutionId === a.id,
  );
  const taskB = restored.activities.find(
    ({ scopeExecutionId }) => scopeExecutionId === b.id,
  );
  assert.ok(taskA);
  assert.ok(taskB);
  const partial = advanceUntilStable(
    restarted,
    restarted.completeActivity(restored, taskA.id).instance,
    supplied,
  ).instance;
  assert.deepEqual(
    partial.scopeExecutions.map(({ id }) => id),
    [b.id],
  );
  assert.deepEqual(partial.activities, [taskB]);
  const finished = advanceUntilStable(
    restarted,
    restarted.completeActivity(partial, taskB.id).instance,
    supplied,
  ).instance;
  assert.equal(finished.status, "completed");
  assert.deepEqual(finished.scopeExecutions, []);
});
