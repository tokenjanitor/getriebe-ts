import assert from "node:assert/strict";
import { test } from "node:test";
import { EXPRESSION_LANGUAGE } from "@getriebe/expressions";
import { decodeProcessValue, type ProcessData } from "@getriebe/process-values";
import {
  Workflow,
  type WorkflowDefinition,
  WorkflowDefinitionError,
} from "@getriebe/workflow";

const guard = (source: string) => ({ source, language: EXPRESSION_LANGUAGE });
const boolean = (value: boolean) => decodeProcessValue("boolean", value);

function run(workflow: Workflow, data: ProcessData = {}) {
  const nodes: string[] = [];
  let instance = workflow.start();
  for (let i = 0; instance.status === "running" && i < 30; i++) {
    const step = workflow.advance(instance, data);
    instance = step.instance;
    if (step.executedNodeId !== undefined) nodes.push(step.executedNodeId);
  }
  return { instance, nodes };
}

const exclusive = {
  id: "exclusive",
  fields: { ok: "boolean" },
  nodes: [
    { id: "start", kind: "start" },
    { id: "choice", kind: "xor", defaultFlowId: "f4" },
    { id: "a", kind: "step" },
    { id: "b", kind: "step" },
    { id: "join", kind: "xor" },
    { id: "end", kind: "end" },
    { id: "no", kind: "end" },
  ],
  flows: [
    { id: "f1", source: "start", target: "choice" },
    { id: "f4", source: "choice", target: "no" },
    { id: "f2", source: "choice", target: "a", condition: guard("ok") },
    { id: "f3", source: "choice", target: "b", condition: guard("ok") },
    { id: "f5", source: "a", target: "join" },
    { id: "f6", source: "b", target: "join" },
    { id: "f7", source: "join", target: "end" },
  ],
} satisfies WorkflowDefinition;

test("XOR uses the first matching branch, feeds its join, and defers the default", () => {
  const workflow = new Workflow(exclusive);
  const matched = run(workflow, { ok: boolean(true) });
  assert.deepEqual(matched.nodes, ["start", "choice", "a", "join", "end"]);
  assert.equal(matched.instance.status, "completed");
  assert.deepEqual(run(workflow, { ok: boolean(false) }).instance.reachedEnds, [
    "no",
  ]);
  const missing = run(workflow);
  assert.equal(missing.instance.failure?.code, "condition-error");
  assert.deepEqual(missing.nodes, ["start"]);
});

test("XOR without a default reports a no-match failure", () => {
  const workflow = new Workflow({
    ...exclusive,
    nodes: exclusive.nodes
      .filter(({ id }) => id !== "no")
      .map((node) =>
        node.id === "choice" ? { id: node.id, kind: "xor" } : node,
      ),
    flows: exclusive.flows.filter(({ id }) => id !== "f4"),
  });
  const failure = run(workflow, { ok: boolean(false) }).instance;
  assert.deepEqual(failure.failure, {
    code: "no-matching-route",
    nodeId: "choice",
  });
  assert.deepEqual(
    workflow.restore(failure.snapshot()).failure,
    failure.failure,
  );
});

const parallel = {
  id: "parallel",
  nodes: [
    { id: "start", kind: "start" },
    { id: "split", kind: "and" },
    { id: "join", kind: "and" },
    { id: "a", kind: "step" },
    { id: "b", kind: "step" },
    { id: "end", kind: "end" },
  ],
  flows: [
    { id: "f1", source: "start", target: "split" },
    { id: "f2", source: "split", target: "a" },
    { id: "f3", source: "split", target: "b" },
    { id: "f4", source: "a", target: "join" },
    { id: "f5", source: "b", target: "join" },
    { id: "f6", source: "join", target: "end" },
  ],
} satisfies WorkflowDefinition;

test("AND join waits for both branches even when it precedes them in definition order", () => {
  const { instance, nodes } = run(new Workflow(parallel));
  assert.equal(instance.status, "completed");
  assert.deepEqual(nodes, ["start", "split", "a", "b", "join", "end"]);
});

test("one parallel end does not stop the other branch, including across a snapshot", () => {
  const workflow = new Workflow({
    ...parallel,
    nodes: parallel.nodes
      .filter(({ id }) => id !== "join")
      .map((node) =>
        node.id === "a" || node.id === "b"
          ? { id: node.id, kind: "end" as const }
          : node,
      )
      .filter(({ id }) => id !== "end"),
    flows: parallel.flows.slice(0, 3),
  });
  let instance = workflow.start();
  for (const _id of ["start", "split", "a"])
    instance = workflow.advance(instance).instance;
  assert.equal(instance.status, "running");
  assert.deepEqual(instance.reachedEnds, ["a"]);
  const finished = workflow.advance(
    workflow.restore(instance.snapshot()),
  ).instance;
  assert.deepEqual(finished.reachedEnds, ["a", "b"]);
  assert.equal(finished.status, "completed");
});

const graphLoop = {
  id: "graph-loop",
  fields: { repeat: "boolean" },
  nodes: [
    { id: "start", kind: "start" },
    { id: "header", kind: "xor" },
    { id: "review", kind: "step" },
    { id: "repeat", kind: "xor", defaultFlowId: "done-flow" },
    { id: "end", kind: "end" },
  ],
  flows: [
    { id: "start-flow", source: "start", target: "header" },
    { id: "review-flow", source: "header", target: "review" },
    { id: "repeat-flow", source: "review", target: "repeat" },
    {
      id: "again-flow",
      source: "repeat",
      target: "header",
      condition: guard("repeat"),
    },
    { id: "done-flow", source: "repeat", target: "end" },
  ],
} satisfies WorkflowDefinition;

test("a graph loop revisits the activity and can exit using new inputs", () => {
  const workflow = new Workflow(graphLoop);
  let instance = workflow.start();
  const expected = [
    "start",
    "header",
    "review",
    "repeat",
    "header",
    "review",
    "repeat",
    "end",
  ];
  for (const [index, id] of expected.entries()) {
    const step = workflow.advance(instance, { repeat: boolean(index < 6) });
    assert.equal(step.executedNodeId, id);
    instance = step.instance;
  }
  assert.equal(instance.status, "completed");
  assert.throws(
    () =>
      new Workflow({
        ...graphLoop,
        nodes: graphLoop.nodes.map((node) =>
          node.id === "review" ? { id: node.id, kind: "xor" } : node,
        ),
      }),
    (error) =>
      error instanceof WorkflowDefinitionError && error.code === "invalid-loop",
  );
});

test("activity loops check before or after an iteration and honor a modeled maximum", () => {
  const make = (testBefore: boolean, maximum?: number) =>
    new Workflow({
      id: "bounded-activity",
      fields: { repeat: "boolean" },
      nodes: [
        { id: "start", kind: "start" },
        {
          id: "work",
          kind: "step",
          loop: {
            testBefore,
            condition: guard("repeat"),
            ...(maximum === undefined ? {} : { maximum }),
          },
        },
        { id: "end", kind: "end" },
      ],
      flows: [
        { id: "f1", source: "start", target: "work" },
        { id: "f2", source: "work", target: "end" },
      ],
    });
  assert.deepEqual(run(make(true), { repeat: boolean(false) }).nodes, [
    "start",
    "end",
  ]);
  assert.deepEqual(run(make(false), { repeat: boolean(false) }).nodes, [
    "start",
    "work",
    "end",
  ]);
  assert.deepEqual(run(make(true, 2), { repeat: boolean(true) }).nodes, [
    "start",
    "work",
    "work",
    "end",
  ]);
  const loop = make(false, 1);
  const active = loop.advance(loop.advance(loop.start()).instance).instance;
  const left = loop.advance(loop.restore(active.snapshot())).instance;
  assert.equal(loop.advance(left).instance.status, "completed");
});

test("an AND split and join inside a graph loop synchronize each traversal", () => {
  const workflow = new Workflow({
    ...graphLoop,
    nodes: [
      ...graphLoop.nodes,
      { id: "split", kind: "and" },
      { id: "check", kind: "step" },
      { id: "sync", kind: "and" },
    ],
    flows: [
      ...graphLoop.flows.filter(
        ({ id }) => id !== "review-flow" && id !== "repeat-flow",
      ),
      { id: "to-split", source: "header", target: "split" },
      { id: "to-review", source: "split", target: "review" },
      { id: "to-check", source: "split", target: "check" },
      { id: "review-sync", source: "review", target: "sync" },
      { id: "check-sync", source: "check", target: "sync" },
      { id: "sync-choice", source: "sync", target: "repeat" },
    ],
  });
  let instance = workflow.start();
  const traversed: string[] = [];
  let repeat = true;
  for (let i = 0; i < 30 && instance.status === "running"; i++) {
    const step = workflow.advance(instance, { repeat: boolean(repeat) });
    instance = step.instance;
    if (step.executedNodeId !== undefined) traversed.push(step.executedNodeId);
    if (step.executedNodeId === "repeat") repeat = false;
  }
  assert.equal(instance.status, "completed");
  assert.deepEqual(traversed, [
    "start",
    "header",
    "split",
    "review",
    "check",
    "sync",
    "repeat",
    "header",
    "split",
    "review",
    "check",
    "sync",
    "repeat",
    "end",
  ]);
});
