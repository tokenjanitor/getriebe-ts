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

function advanceUntilStable(workflow: Workflow, instance: WorkflowInstance) {
  const executed: string[] = [];
  for (;;) {
    const next = workflow.advance(instance);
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
