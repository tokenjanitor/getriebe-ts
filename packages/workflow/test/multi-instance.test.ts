import assert from "node:assert/strict";
import type { ProcessData } from "@getriebe/process-values";
import {
  Workflow,
  WorkflowActivityError,
  WorkflowActivityResultError,
  type WorkflowDefinition,
} from "@getriebe/workflow";
import { test } from "vitest";

const definition = {
  id: "parallel-review",
  fields: { reviewKinds: "string-list", reviewVotes: "boolean-list" },
  nodes: [
    { id: "start", kind: "start" },
    {
      id: "review",
      kind: "userTask",
      multiInstance: {
        inputField: "reviewKinds",
        outputField: "reviewVotes",
        roleByItem: {
          budget: "budget-reviewer",
          einkauf: "purchasing-reviewer",
        },
      },
    },
    { id: "route", kind: "xor", defaultFlowId: "reject" },
    { id: "approved", kind: "end" },
    { id: "rework", kind: "end" },
  ],
  flows: [
    { id: "begin", source: "start", target: "review" },
    { id: "decide", source: "review", target: "route" },
    {
      id: "approve",
      source: "route",
      target: "approved",
      condition: {
        language:
          "https://tokenjanitor.github.io/getriebe/languages/expression/v1",
        source: "all(reviewVotes)",
      },
    },
    { id: "reject", source: "route", target: "rework" },
  ],
} as const satisfies WorkflowDefinition;

const data: ProcessData = {
  reviewKinds: { kind: "string-list", value: ["budget", "einkauf"] },
};

test.each([
  { purchasingVote: true, end: "approved" },
  { purchasingVote: false, end: "rework" },
])(
  "the last vote publishes results in input order and reaches $end",
  ({ purchasingVote, end }) => {
    const workflow = new Workflow(definition);
    const entry = workflow.advance(workflow.start(), data).instance;
    const active = workflow.advance(entry, data);
    const [budget, purchasing] = active.activatedActivities ?? [];
    assert.ok(budget && purchasing);
    assert.equal(active.activatedActivity, undefined);
    assert.notEqual(budget.id, purchasing.id);
    assert.deepEqual(
      [budget.multiInstance, purchasing.multiInstance],
      [
        {
          roundId: budget.multiInstance?.roundId,
          index: 0,
          item: "budget",
          resourceId: "budget-reviewer",
        },
        {
          roundId: budget.multiInstance?.roundId,
          index: 1,
          item: "einkauf",
          resourceId: "purchasing-reviewer",
        },
      ],
    );
    assert.throws(
      () => workflow.completeActivity(active.instance, purchasing.id),
      WorkflowActivityResultError,
    );
    const partial = workflow.completeActivity(
      active.instance,
      purchasing.id,
      purchasingVote,
    );
    assert.equal(partial.completedActivity?.id, purchasing.id);
    assert.equal(partial.executedNodeId, undefined);
    assert.equal(partial.dataUpdates, undefined);
    assert.deepEqual(partial.instance.activities, [budget]);
    assert.equal(
      workflow.advance(partial.instance, data).instance,
      partial.instance,
    );

    const restarted = new Workflow(definition);
    const restored = restarted.restore(partial.instance.snapshot());
    assert.deepEqual(restored.activities, [budget]);
    assert.throws(
      () => restarted.completeActivity(restored, purchasing.id, true),
      WorkflowActivityError,
    );
    const completed = restarted.completeActivity(restored, budget.id, true);
    assert.equal(completed.executedNodeId, "review");
    assert.deepEqual(completed.dataUpdates, {
      reviewVotes: { kind: "boolean-list", value: [true, purchasingVote] },
    });
    const published = { ...data, ...completed.dataUpdates };
    const routed = restarted.advance(completed.instance, published).instance;
    assert.deepEqual(
      restarted.advance(routed, published).instance.reachedEnds,
      [end],
    );
  },
);

test("checks the entire input before activating any part of a round", () => {
  const workflow = new Workflow(definition);
  const entry = workflow.advance(workflow.start()).instance;
  for (const [items, diagnostic] of [
    [[], "nonempty"],
    [["budget", "missing"], "missing"],
    [["budget", "budget"], "Duplicate"],
  ] as const) {
    const result = workflow.advance(entry, {
      reviewKinds: { kind: "string-list", value: items },
    });
    assert.deepEqual(result.instance.activities, []);
    assert.equal(result.instance.failure?.code, "invalid-multi-instance-input");
    assert.match(
      JSON.stringify(result.instance.failure),
      new RegExp(diagnostic),
    );
  }
});
