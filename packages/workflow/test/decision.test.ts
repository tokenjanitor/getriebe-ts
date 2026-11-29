import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeProcessValue, type ProcessData } from "@getriebe/process-values";
import { test } from "vitest";
import { findBpmnNode, importBpmn } from "../../bpmn/src/index.ts";
import { Workflow } from "../src/index.ts";

const xml = readFileSync(
  new URL("../../bpmn/fixtures/business-rule-task.bpmn", import.meta.url),
  "utf8",
);
const imported = importBpmn(xml);
assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
const task = findBpmnNode(imported.model, "determineReviews");
assert.equal(task?.kind, "businessRuleTask");
const workflow = new Workflow({
  id: imported.model.processId,
  fields: imported.model.fields,
  nodes: [
    { id: "submitted", kind: "start" },
    {
      id: task.id,
      kind: task.kind,
      decision: {
        tableId: task.decision.id,
        inputField: task.inputs[0].source,
        outputField: task.outputs[0].target,
        rules: task.decision.rules,
      },
    },
    { id: "readReviews", kind: "userTask", requiredInputs: ["reviewKinds"] },
    { id: "done", kind: "end" },
  ],
  flows: imported.model.flows,
});

test.each([
  ["9999.99", "standardReviews", ["budget", "einkauf"]],
  [
    "9999.999999999999999999999999999999",
    "standardReviews",
    ["budget", "einkauf"],
  ],
  ["10000", "extendedReviews", ["budget", "einkauf", "compliance"]],
  ["10000.01", "extendedReviews", ["budget", "einkauf", "compliance"]],
] as const)(
  "automatically decides for %s with exact decimal comparison",
  (amount, rule, kinds) => {
    const data = { amount: decodeProcessValue("decimal", amount) };
    const started = workflow.advance(workflow.start(), data).instance;
    const decided = workflow.advance(started, data);
    assert.equal(decided.decision?.nodeId, "determineReviews");
    assert.equal(decided.decision?.tableId, "requiredReviewsTable");
    assert.equal(decided.decision?.ruleId, rule);
    assert.ok(decided.decision?.executionId);
    assert.deepEqual(decided.dataUpdates, {
      reviewKinds: { kind: "string-list" as const, value: kinds },
    });
    const restored = workflow.restore(decided.instance.snapshot());
    const waiting = workflow.advance(restored, {
      ...data,
      ...decided.dataUpdates,
    });
    assert.equal(waiting.decision, undefined);
    assert.deepEqual(
      waiting.instance.activities.map(({ nodeId }) => nodeId),
      ["readReviews"],
    );
  },
);

test.each<ProcessData>([{}, { amount: { kind: "string", value: "10000" } }])(
  "stops at the Business Rule Task when the input is missing or has the wrong type",
  (data) => {
    const started = workflow.advance(workflow.start(), data).instance;
    const result = workflow.advance(started, data);
    assert.deepEqual(result.instance.failure, {
      code: "invalid-decision-input",
      nodeId: "determineReviews",
      message: "Expected a valid decimal in field amount",
    });
    assert.deepEqual(result.instance.activities, []);
    assert.equal(result.dataUpdates, undefined);
    assert.equal(result.decision, undefined);
    assert.deepEqual(
      workflow.restore(result.instance.snapshot()).failure,
      result.instance.failure,
    );
  },
);
