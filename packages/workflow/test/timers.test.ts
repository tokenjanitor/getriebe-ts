import assert from "node:assert/strict";
import { EXPRESSION_LANGUAGE } from "@getriebe/expressions";
import type { ProcessData } from "@getriebe/process-values";
import {
  Workflow,
  WorkflowActivityError,
  type WorkflowDefinition,
  type WorkflowInstance,
  WorkflowTimeError,
} from "@getriebe/workflow";
import { test } from "vitest";

const flow = (id: string, source: string, target: string) => ({
  id,
  source,
  target,
});
const definition = {
  id: "review",
  nodes: [
    { id: "start", kind: "start" },
    { id: "review", kind: "userTask" },
    {
      id: "deadline",
      kind: "boundaryTimer",
      attachedTo: "review",
      durationMs: 500,
    },
    { id: "done", kind: "end" },
    { id: "expired", kind: "end" },
  ],
  flows: [
    flow("begin", "start", "review"),
    flow("finish", "review", "done"),
    flow("timeout", "deadline", "expired"),
  ],
} satisfies WorkflowDefinition;

function drive(
  workflow: Workflow,
  instance: WorkflowInstance,
  now: number,
  data: ProcessData = {},
): WorkflowInstance {
  while (instance.status === "running") {
    const next = workflow.advance(instance, data, { now }).instance;
    if (next === instance) break;
    instance = next;
  }
  return instance;
}

test("timed activation needs caller time and rejects an unrepresentable due time", () => {
  const workflow = new Workflow(definition);
  const atReview = workflow.advance(workflow.start()).instance;
  const before = atReview.snapshot();
  assert.throws(() => workflow.advance(atReview), WorkflowTimeError);
  assert.throws(
    () => workflow.advance(atReview, {}, { now: 253_402_300_799_500 }),
    WorkflowTimeError,
  );
  assert.equal(atReview.snapshot(), before);
  assert.throws(() => workflow.fireDueTimer(atReview, 0.1), WorkflowTimeError);
  const next = workflow.advance(atReview, {}, { now: 253_402_300_799_499 });
  assert.equal(next.activatedActivity?.dueAt, 253_402_300_799_999);
});

test("restore preserves the deadline and exactly one path can consume the same activation", () => {
  const workflow = new Workflow(definition);
  const waiting = drive(workflow, workflow.start(), 100);
  const timer = waiting.nextTimer;
  assert.ok(timer);
  assert.equal(timer.dueAt, 600);
  assert.deepEqual(workflow.fireDueTimer(waiting, 599), {
    status: "ignored",
    instance: waiting,
  });
  const restarted = new Workflow(definition);
  const restored = restarted.restore(waiting.snapshot());
  assert.deepEqual(restored.nextTimer, timer);
  assert.deepEqual(restored.activities, waiting.activities);

  const fired = restarted.fireDueTimer(restored, 600, timer.activityId);
  assert.equal(fired.status, "fired");
  assert.deepEqual(fired.timer, timer);
  assert.equal(fired.executedNodeId, "deadline");
  assert.equal(fired.instance.nextTimer, undefined);
  assert.throws(
    () => restarted.completeActivity(fired.instance, timer.activityId),
    WorkflowActivityError,
  );
  assert.deepEqual(
    restarted.fireDueTimer(fired.instance, 900, timer.activityId),
    { status: "ignored", instance: fired.instance },
  );
  assert.deepEqual(drive(restarted, fired.instance, 900).reachedEnds, [
    "expired",
  ]);

  const completed = restarted.completeActivity(
    restored,
    timer.activityId,
  ).instance;
  assert.equal(completed.nextTimer, undefined);
  assert.equal(
    restarted.fireDueTimer(completed, 900, timer.activityId).status,
    "ignored",
  );
  assert.deepEqual(drive(restarted, completed, 900).reachedEnds, ["done"]);

  const corrupt = waiting
    .snapshot()
    .replace(`"deadlines":{"${timer.activityId}":600}`, '"deadlines":{}');
  assert.throws(() => restarted.restore(corrupt), /due time/);
});

test("earliest is selected across branches and targeted processing can select a specific due occurrence", () => {
  const workflow = new Workflow({
    id: "parallel-reviews",
    nodes: [
      ...definition.nodes.filter(({ id }) => id !== "expired"),
      { id: "fork", kind: "and" },
      { id: "normalOrTimeout", kind: "xor" },
      { id: "other", kind: "userTask" },
      {
        id: "otherDeadline",
        kind: "boundaryTimer",
        attachedTo: "other",
        durationMs: 250,
      },
      { id: "both", kind: "and" },
      { id: "otherMerge", kind: "xor" },
    ],
    flows: [
      flow("begin", "start", "fork"),
      flow("toReview", "fork", "review"),
      flow("otherReview", "fork", "other"),
      flow("normal", "review", "normalOrTimeout"),
      flow("timeout", "deadline", "normalOrTimeout"),
      flow("otherNormal", "other", "otherMerge"),
      flow("otherTimeout", "otherDeadline", "otherMerge"),
      flow("firstDone", "normalOrTimeout", "both"),
      flow("secondDone", "otherMerge", "both"),
      flow("finish", "both", "done"),
    ],
  });
  const waiting = drive(workflow, workflow.start(), 100);
  const other = waiting.activities.find(({ nodeId }) => nodeId === "other");
  const review = waiting.activities.find(({ nodeId }) => nodeId === "review");
  assert.ok(other && review);
  assert.deepEqual(waiting.nextTimer, { activityId: other.id, dueAt: 350 });
  assert.equal(
    workflow.fireDueTimer(waiting, 350, review.id).status,
    "ignored",
  );
  const selected = workflow.fireDueTimer(waiting, 600, review.id);
  assert.equal(selected.status, "fired");
  assert.deepEqual(selected.instance.nextTimer, waiting.nextTimer);
  const earliest = workflow.fireDueTimer(selected.instance, 600);
  assert.equal(earliest.status, "fired");
  assert.equal(earliest.timer.activityId, other.id);
  assert.deepEqual(drive(workflow, earliest.instance, 600).reachedEnds, [
    "done",
  ]);
});

test("a graph-loop revisit starts a new full duration and ignores the previous activation ID", () => {
  const workflow = new Workflow({
    id: "repeating-review",
    fields: { repeat: "boolean" },
    nodes: [
      ...definition.nodes.filter(({ id }) => id !== "expired"),
      { id: "header", kind: "xor" },
      { id: "merge", kind: "xor" },
      { id: "again", kind: "xor", defaultFlowId: "finish" },
    ],
    flows: [
      flow("begin", "start", "header"),
      flow("reviewFlow", "header", "review"),
      flow("normal", "review", "merge"),
      flow("timeout", "deadline", "merge"),
      flow("decision", "merge", "again"),
      {
        ...flow("back", "again", "header"),
        condition: { source: "repeat", language: EXPRESSION_LANGUAGE },
      },
      flow("finish", "again", "done"),
    ],
  });
  const first = drive(workflow, workflow.start(), 100);
  const oldTimer = first.nextTimer;
  assert.ok(oldTimer);
  const expired = workflow.fireDueTimer(first, 600).instance;
  const second = drive(workflow, expired, 900, {
    repeat: { kind: "boolean", value: true },
  });
  const newTimer = second.nextTimer;
  assert.ok(newTimer);
  assert.notEqual(newTimer.activityId, oldTimer.activityId);
  assert.equal(newTimer.dueAt, 1400);
  assert.deepEqual(workflow.fireDueTimer(second, 1500, oldTimer.activityId), {
    status: "ignored",
    instance: second,
  });
  assert.equal(workflow.fireDueTimer(second, 1399).status, "ignored");
  assert.equal(workflow.fireDueTimer(second, 1400).status, "fired");
});

test("restores a standalone timer and terminates only its own Sub-Process execution", () => {
  const scoped = {
    id: "scoped",
    nodes: [
      { id: "start", kind: "start" },
      { id: "split", kind: "and" },
      {
        id: "confirmation",
        kind: "subProcess",
        scope: {
          nodes: [
            { id: "scopeStart", kind: "start" },
            { id: "scopeSplit", kind: "and" },
            { id: "confirm", kind: "userTask" },
            { id: "confirmed", kind: "terminateEnd" },
            { id: "reminder", kind: "intermediateTimer", durationMs: 30 },
            { id: "send", kind: "serviceTask" },
            { id: "reminded", kind: "end" },
          ],
          flows: [
            flow("scopeBegin", "scopeStart", "scopeSplit"),
            flow("toConfirm", "scopeSplit", "confirm"),
            flow("toTimer", "scopeSplit", "reminder"),
            flow("toTerminate", "confirm", "confirmed"),
            flow("toService", "reminder", "send"),
            flow("toReminderEnd", "send", "reminded"),
          ],
        },
      },
      { id: "anotherTask", kind: "userTask" },
      { id: "confirmedEnd", kind: "end" },
      { id: "anotherEnd", kind: "end" },
    ],
    flows: [
      flow("toSplit", "start", "split"),
      flow("toScope", "split", "confirmation"),
      flow("toAnother", "split", "anotherTask"),
      flow("finishScope", "confirmation", "confirmedEnd"),
      flow("finishAnother", "anotherTask", "anotherEnd"),
    ],
  } satisfies WorkflowDefinition;

  const original = new Workflow(scoped);
  const waiting = drive(original, original.start(), 100);
  const workflow = new Workflow(scoped);
  const restored = workflow.restore(waiting.snapshot());
  const [timer] = restored.intermediateTimers;
  const confirm = restored.activities.find(
    ({ nodeId }) => nodeId === "confirm",
  );
  const other = restored.activities.find(
    ({ nodeId }) => nodeId === "anotherTask",
  );
  assert.ok(timer && confirm && other);
  assert.equal(timer.scopeExecutionId, confirm.scopeExecutionId);
  assert.equal(timer.dueAt, 130);
  assert.equal(workflow.fireDueTimer(restored, 129).status, "ignored");

  const terminated = workflow.advance(
    workflow.completeActivity(restored, confirm.id).instance,
    {},
    { now: 110 },
  );
  assert.equal(terminated.termination?.eventId, "confirmed");
  assert.deepEqual(terminated.termination?.withdrawnTimers, [timer]);
  const resumed = drive(
    workflow,
    workflow.restore(terminated.instance.snapshot()),
    130,
  );
  assert.deepEqual(resumed.activities, [other]);
  assert.deepEqual(resumed.reachedEnds, ["confirmedEnd"]);
  assert.deepEqual(resumed.scopeExecutions, []);
  assert.equal(
    workflow.fireDueTimer(resumed, 130, timer.activityId).status,
    "ignored",
  );

  const fired = workflow.fireDueTimer(restored, 130);
  assert.equal(fired.status, "fired");
  const sending = drive(workflow, fired.instance, 130);
  const service = sending.activities.find(({ nodeId }) => nodeId === "send");
  assert.ok(service);
  const afterReminder = drive(
    workflow,
    workflow.completeActivity(sending, service.id).instance,
    130,
  );
  assert.ok(afterReminder.activities.some(({ id }) => id === confirm.id));
  assert.equal(afterReminder.nextTimer, undefined);
  assert.deepEqual(afterReminder.reachedEnds, []);
});

test("a one-shot reminder keeps the original activation and its independent branch waits", () => {
  const workflow = new Workflow({
    ...definition,
    nodes: [
      ...definition.nodes.map((node) =>
        node.kind === "boundaryTimer" ? { ...node, interrupting: false } : node,
      ),
      { id: "send", kind: "serviceTask" },
    ],
    flows: [
      ...definition.flows.filter(({ id }) => id !== "timeout"),
      flow("timeout", "deadline", "send"),
      flow("sent", "send", "expired"),
    ],
  });
  const waiting = drive(workflow, workflow.start(), 100);
  const [review] = waiting.activities;
  assert.ok(review);
  assert.equal(review.reminderAt, 600);
  assert.equal(workflow.restore(waiting.snapshot()).nextTimer?.dueAt, 600);
  assert.equal(waiting.effectiveDueAt(review), undefined);
  assert.equal(workflow.fireDueTimer(waiting, 599).status, "ignored");

  const fired = workflow.fireDueTimer(waiting, 600);
  assert.equal(fired.status, "fired");
  assert.equal(fired.executedNodeId, "deadline");
  const sending = drive(
    workflow,
    workflow.restore(fired.instance.snapshot()),
    600,
  );
  const activeReview = sending.activities.find(({ id }) => id === review.id);
  const service = sending.activities.find(({ nodeId }) => nodeId === "send");
  assert.ok(activeReview && service);
  assert.equal(activeReview.reminderAt, undefined);
  assert.equal(
    workflow.fireDueTimer(sending, 900, review.id).status,
    "ignored",
  );

  const confirmed = drive(
    workflow,
    workflow.completeActivity(sending, review.id).instance,
    601,
  );
  assert.equal(confirmed.status, "running");
  assert.deepEqual(confirmed.reachedEnds, ["done"]);
  assert.deepEqual(confirmed.activities, [service]);
  const finished = drive(
    workflow,
    workflow.completeActivity(confirmed, service.id).instance,
    602,
  );
  assert.equal(finished.status, "completed");
  assert.deepEqual(finished.reachedEnds, ["done", "expired"]);

  const completedFirst = drive(
    workflow,
    workflow.completeActivity(waiting, review.id).instance,
    599,
  );
  assert.equal(completedFirst.status, "completed");
  assert.equal(
    workflow.fireDueTimer(completedFirst, 600, review.id).status,
    "ignored",
  );
});
