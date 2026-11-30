import assert from "node:assert/strict";
import { EXPRESSION_LANGUAGE } from "@getriebe/expressions";
import { decodeProcessValue, type ProcessData } from "@getriebe/process-values";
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

test.each([
  { resourceId: "purchasing-reviewer" },
  { roleByItem: { budget: "budget-reviewer", einkauf: "purchasing-reviewer" } },
] as const)(
  "sequential members use one input snapshot with $resourceId$roleByItem",
  (role) => {
    const [start, review, ...remaining] = definition.nodes;
    const sequential = {
      ...definition,
      fields: { ...definition.fields, orderNumber: "string", quantity: "long" },
      nodes: [
        start,
        {
          ...review,
          requiredInputs: ["orderNumber", "quantity"],
          multiInstance: {
            inputField: "reviewKinds",
            outputField: "reviewVotes",
            sequential: true,
            ...role,
          },
        },
        ...remaining,
      ],
    } as const satisfies WorkflowDefinition;
    const workflow = new Workflow(sequential);
    const entry = workflow.advance(workflow.start()).instance;
    const input = {
      ...data,
      orderNumber: { kind: "string", value: "Order 17" },
      quantity: decodeProcessValue("long", "10"),
    } as const satisfies ProcessData;
    const active = workflow.advance(entry, input);
    const [first] = active.instance.activities;
    assert.ok(first?.multiInstance);
    assert.equal(first.multiInstance.item, "budget");
    assert.equal(
      first.multiInstance.resourceId,
      "resourceId" in role ? role.resourceId : "budget-reviewer",
    );
    assert.deepEqual(active.activatedActivities, [first]);
    assert.deepEqual(first.roundInputs, {
      reviewKinds: ["budget", "einkauf"],
      orderNumber: "Order 17",
      quantity: "10",
    });
    const partial = workflow.completeActivity(active.instance, first.id, false);
    assert.equal(partial.dataUpdates, undefined);
    assert.equal(partial.executedNodeId, undefined);
    const restarted = new Workflow(sequential);
    const restored = restarted.restore(partial.instance.snapshot());
    const [second] = restored.activities;
    assert.ok(second?.multiInstance);
    assert.deepEqual(partial.activatedActivities, [second]);
    assert.notEqual(second.id, first.id);
    assert.equal(second.multiInstance.roundId, first.multiInstance.roundId);
    assert.equal(second.multiInstance.item, "einkauf");
    assert.equal(second.multiInstance.resourceId, "purchasing-reviewer");
    assert.deepEqual(second.roundInputs, first.roundInputs);
    assert.throws(
      () => restarted.completeActivity(restored, first.id, true),
      WorkflowActivityError,
    );
    const final = restarted.completeActivity(restored, second.id, true);
    assert.equal(final.executedNodeId, "review");
    assert.deepEqual(final.instance.activities, []);
    const published: ProcessData = { ...input, ...final.dataUpdates };
    assert.deepEqual(final.dataUpdates, {
      reviewVotes: { kind: "boolean-list" as const, value: [false, true] },
    });
    const route = restarted.advance(final.instance, published);
    assert.deepEqual(
      restarted.advance(route.instance, published).instance.reachedEnds,
      ["rework"],
    );
  },
);

test("a Completion Condition publishes only accepted votes in input order", () => {
  const [start, review, ...remaining] = definition.nodes;
  const workflow = new Workflow({
    ...definition,
    nodes: [
      start,
      {
        ...review,
        multiInstance: {
          ...review.multiInstance,
          roleByItem: {
            ...review.multiInstance.roleByItem,
            compliance: "compliance-reviewer",
          },
          completionCondition: {
            source: "reviewVote = false",
            language: EXPRESSION_LANGUAGE,
            outputItem: "reviewVote",
          },
        },
      },
      ...remaining,
    ],
  });
  const input = {
    reviewKinds: {
      kind: "string-list",
      value: ["budget", "einkauf", "compliance"],
    },
  } as const satisfies ProcessData;
  const entry = workflow.advance(workflow.start()).instance;
  const active = workflow.advance(entry, input).instance;
  const [budget, purchasing, compliance] = active.activities;
  assert.ok(budget && purchasing && compliance);
  const partial = workflow.completeActivity(active, compliance.id, true);
  assert.equal(partial.dataUpdates, undefined);
  const completed = workflow.completeActivity(
    partial.instance,
    budget.id,
    false,
  );
  assert.deepEqual(completed.multiInstanceCompletion, {
    vote: false,
    withdrawnActivities: [purchasing],
  });
  assert.deepEqual(completed.dataUpdates, {
    reviewVotes: { kind: "boolean-list" as const, value: [false, true] },
  });
  assert.throws(
    () => workflow.completeActivity(completed.instance, purchasing.id, true),
    WorkflowActivityError,
  );
  const published = { ...input, ...completed.dataUpdates };
  const routed = workflow.advance(completed.instance, published).instance;
  assert.deepEqual(workflow.advance(routed, published).instance.reachedEnds, [
    "rework",
  ]);
});
