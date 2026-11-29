import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importBpmn } from "@getriebe/bpmn";
import {
  checkModelBehavior,
  defaultBehaviorLimits,
} from "@getriebe/model-check";
import { test } from "vitest";
import { compile } from "../src/compile.js";
import { explore, isCompleted, type State } from "../src/explore.js";

test("explores both internal end orders before the outer continuation", () => {
  const xml = readFileSync(
    new URL("../../bpmn/fixtures/embedded-parallel-ends.bpmn", import.meta.url),
    "utf8",
  );
  const imported = importBpmn(xml);
  assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
  const report = checkModelBehavior(imported.model);
  assert.equal(report.closed, true);
  assert.ok(report.behavioralChecks.every(({ result }) => result === "proven"));
  const graph = explore(
    compile(imported.model, defaultBehaviorLimits.maxLiveTokens),
    defaultBehaviorLimits,
  );
  function follow(state: State, elementId: string) {
    const edge = state.edges.find(
      ({ action }) => action.step.elementId === elementId,
    );
    assert.ok(edge?.target, elementId);
    return edge.target;
  }
  const split = follow(
    follow(
      follow(follow(graph.initial, "submitted"), "reviewRound"),
      "roundStarted",
    ),
    "splitReviews",
  );
  for (const [first, firstEnd, second, secondEnd] of [
    ["checkBudget", "budgetChecked", "checkPurchasing", "purchasingChecked"],
    ["checkPurchasing", "purchasingChecked", "checkBudget", "budgetChecked"],
  ] as const) {
    const partial = follow(follow(split, first), firstEnd);
    assert.equal(partial.ended, false);
    assert.deepEqual(
      partial.edges.map(({ action }) => action.step.elementId),
      [second],
    );
    const ready = follow(follow(partial, second), secondEnd);
    assert.equal(ready.ended, false);
    assert.equal(ready.edges.length, 1);
    assert.equal(ready.edges[0]?.action.step.outcome, "scope-completed");
    const after = follow(ready, "reviewRound");
    assert.deepEqual(
      after.edges.map(({ action }) => action.step.elementId),
      ["reviewResult"],
    );
    assert.equal(
      isCompleted(follow(follow(after, "reviewResult"), "done")),
      true,
    );
  }
});
