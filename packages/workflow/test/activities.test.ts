import assert from "node:assert/strict";
import {
  Workflow,
  WorkflowActivityError,
  WorkflowActivityResultError,
  type WorkflowDefinition,
} from "@getriebe/workflow";
import { test } from "vitest";

const language =
  "https://tokenjanitor.github.io/getriebe/languages/expression/v1";
const yes = { kind: "boolean", value: true } as const;
const no = { kind: "boolean", value: false } as const;

function withReview(loop?: {
  testBefore: boolean;
  condition: { source: string; language: string };
  maximum?: number;
}): WorkflowDefinition {
  return {
    id: "document-review",
    fields: { needsReview: "boolean" },
    nodes: [
      { id: "begin", kind: "start" },
      {
        id: "review",
        kind: "userTask",
        requiredInputs: ["needsReview"],
        ...(loop === undefined ? {} : { loop }),
      },
      { id: "end", kind: "end" },
    ],
    flows: [
      { id: "prepare", source: "begin", target: "review" },
      { id: "register", source: "review", target: "end" },
    ],
  };
}

test("missing inputs wait, a false value is present, and each activation completes at most once in a lineage", () => {
  const workflow = new Workflow(withReview());
  const entry = workflow.advance(workflow.start()).instance;
  assert.deepEqual(workflow.advance(entry), { instance: entry });
  assert.equal(entry.status, "running");
  assert.deepEqual(entry.activities, []);

  const activation = workflow.advance(entry, { needsReview: no });
  assert.equal(activation.executedNodeId, undefined);
  assert.ok(activation.activatedActivity);
  assert.equal(activation.activatedActivity.nodeId, "review");
  assert.equal(activation.activatedActivity.kind, "userTask");
  assert.equal(activation.activatedActivity.iteration, 1);
  assert.deepEqual(activation.instance.activities, [
    activation.activatedActivity,
  ]);
  assert.deepEqual(workflow.advance(activation.instance), {
    instance: activation.instance,
  });

  const restored = new Workflow(withReview());
  const pending = restored.restore(activation.instance.snapshot());
  assert.deepEqual(pending.activities, activation.instance.activities);
  assert.throws(
    () => restored.completeActivity(pending, "nonexistent"),
    (error) =>
      error instanceof WorkflowActivityError && error.code === "not-active",
  );
  const completed = restored.completeActivity(
    pending,
    activation.activatedActivity.id,
  );
  assert.equal(completed.executedNodeId, "review");
  assert.deepEqual(completed.instance.activities, []);
  assert.deepEqual(pending.activities, activation.instance.activities);
  const stale = activation.activatedActivity.id;
  assert.throws(
    () => restored.completeActivity(completed.instance, stale),
    WorkflowActivityError,
  );
  const end = restored.advance(completed.instance).instance;
  assert.equal(end.status, "completed");
  assert.deepEqual(end.reachedEnds, ["end"]);
});

test("an activity blocked on inputs does not stop an independent branch from ending", () => {
  const workflow = new Workflow({
    id: "parallel-review",
    fields: { ready: "boolean" },
    nodes: [
      { id: "begin", kind: "start" },
      { id: "fork", kind: "and" },
      { id: "review", kind: "serviceTask", requiredInputs: ["ready"] },
      { id: "notice", kind: "end" },
      { id: "reviewed", kind: "end" },
    ],
    flows: [
      { id: "start-fork", source: "begin", target: "fork" },
      { id: "fork-review", source: "fork", target: "review" },
      { id: "fork-notice", source: "fork", target: "notice" },
      { id: "review-end", source: "review", target: "reviewed" },
    ],
  });
  const begun = workflow.advance(workflow.start()).instance;
  const forked = workflow.advance(begun).instance;
  const notified = workflow.advance(forked).instance;
  assert.deepEqual(notified.reachedEnds, ["notice"]);
  assert.equal(notified.status, "running");
  assert.deepEqual(workflow.advance(notified), { instance: notified });
  const activated = workflow.advance(notified, { ready: yes });
  assert.ok(activated.activatedActivity);
  assert.equal(activated.activatedActivity.kind, "serviceTask");
  const finished = workflow.completeActivity(
    activated.instance,
    activated.activatedActivity.id,
  );
  const ended = workflow.advance(finished.instance).instance;
  assert.equal(ended.status, "completed");
  assert.deepEqual(ended.reachedEnds, ["notice", "reviewed"]);
});

test("post-tested activity loops use current data and retain a new occurrence across snapshots", () => {
  const workflow = new Workflow(
    withReview({
      testBefore: false,
      condition: { source: "needsReview", language },
    }),
  );
  const entry = workflow.advance(workflow.start()).instance;
  const first = workflow.advance(entry, { needsReview: no });
  assert.ok(first.activatedActivity);
  assert.equal(first.activatedActivity.iteration, 1);
  const firstDone = workflow.completeActivity(
    first.instance,
    first.activatedActivity.id,
  ).instance;
  const second = workflow.advance(firstDone, { needsReview: yes });
  assert.ok(second.activatedActivity);
  assert.notEqual(second.activatedActivity.id, first.activatedActivity.id);
  assert.equal(second.activatedActivity.iteration, 2);

  const snapshot = second.instance.snapshot();
  assert.deepEqual(
    workflow.restore(snapshot).activities,
    second.instance.activities,
  );
  const withoutIteration: unknown = JSON.parse(snapshot);
  assert.ok(
    withoutIteration !== null &&
      typeof withoutIteration === "object" &&
      "loopIterations" in withoutIteration,
  );
  withoutIteration.loopIterations = {};
  assert.throws(
    () => workflow.restore(JSON.stringify(withoutIteration)),
    /iteration count is missing/,
  );

  const secondDone = workflow.completeActivity(
    workflow.restore(snapshot),
    second.activatedActivity.id,
  ).instance;
  const exited = workflow.advance(secondDone, { needsReview: no });
  assert.equal(exited.activatedActivity, undefined);
  assert.equal(workflow.advance(exited.instance).instance.status, "completed");
});

test("a false pre-test can skip the underlying activity before its inputs are available", () => {
  const workflow = new Workflow(
    withReview({ testBefore: true, condition: { source: "false", language } }),
  );
  const entry = workflow.advance(workflow.start()).instance;
  const skipped = workflow.advance(entry);
  assert.equal(skipped.activatedActivity, undefined);
  assert.deepEqual(skipped.instance.activities, []);
  assert.equal(workflow.advance(skipped.instance).instance.status, "completed");
});

test("a declared service fault consumes only the active occurrence and selects its exact boundary", () => {
  const workflow = new Workflow({
    id: "service-fault",
    nodes: [
      { id: "start", kind: "start" },
      { id: "reserve", kind: "serviceTask", errorCodes: ["WINDOW_CLOSED"] },
      {
        id: "caught",
        kind: "boundaryError",
        attachedTo: "reserve",
        errorCode: "WINDOW_CLOSED",
      },
      { id: "reserved", kind: "end" },
      { id: "replan", kind: "end" },
    ],
    flows: [
      { id: "begin", source: "start", target: "reserve" },
      { id: "success", source: "reserve", target: "reserved" },
      { id: "fallback", source: "caught", target: "replan" },
    ],
  });
  const waiting = workflow.advance(workflow.advance(workflow.start()).instance);
  assert.ok(waiting.activatedActivity);
  const id = waiting.activatedActivity.id;
  assert.throws(
    () => workflow.faultServiceActivity(waiting.instance, id, "window_closed"),
    WorkflowActivityResultError,
  );
  const completed = workflow.completeActivity(waiting.instance, id);
  assert.deepEqual(workflow.advance(completed.instance).instance.reachedEnds, [
    "reserved",
  ]);
  const fault = workflow.faultServiceActivity(
    waiting.instance,
    id,
    "WINDOW_CLOSED",
  );
  assert.deepEqual(fault.modeledError, {
    errorCode: "WINDOW_CLOSED",
    throwNodeId: "reserve",
    handlerNodeId: "caught",
    handlerActivityId: id,
  });
  assert.deepEqual(fault.instance.activities, []);
  assert.throws(
    () => workflow.faultServiceActivity(fault.instance, id, "WINDOW_CLOSED"),
    WorkflowActivityError,
  );
  assert.deepEqual(
    workflow.advance(workflow.restore(fault.instance.snapshot())).instance
      .reachedEnds,
    ["replan"],
  );
});
