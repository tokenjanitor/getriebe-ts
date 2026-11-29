import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importBpmn } from "@getriebe/bpmn";
import {
  checkModelBehavior,
  defaultBehaviorLimits,
  deploymentDecision,
} from "@getriebe/model-check";
import { test } from "vitest";
import { compile } from "../src/compile.js";
import { explore, type State } from "../src/explore.js";

test("explores one automatic Business Rule Task transition before the abstract review rounds", () => {
  const xml = readFileSync(
    new URL(
      "../../../apps/server/examples/order-approval-with-reviews-and-deadline.bpmn",
      import.meta.url,
    ),
    "utf8",
  );
  const result = importBpmn(xml);
  assert.equal(result.status, "valid", JSON.stringify(result.diagnostics));
  const report = checkModelBehavior(result.model);
  assert.equal(report.closed, true);
  assert.ok(
    report.behavioralChecks.every(({ assumptions }) =>
      assumptions.some((line) =>
        line.includes("one successful automatic transition"),
      ),
    ),
  );
  assert.equal(deploymentDecision("valid", report).deployable, true);

  const graph = explore(
    compile(result.model, defaultBehaviorLimits.maxLiveTokens),
    defaultBehaviorLimits,
  );
  function follow(state: State, id: string) {
    const edge = state.edges.find(({ action }) => action.step.elementId === id);
    assert.ok(edge?.target, id);
    return edge.target;
  }
  const enabled = [
    "submitted",
    "reviewEntry",
    "reviewRound",
    "roundStarted",
  ].reduce(follow, graph.initial);
  assert.equal(enabled.edges.length, 1);
  const [decision] = enabled.edges;
  assert.equal(decision?.action.step.elementId, "determineReviews");
  assert.equal(decision.action.step.scopeId, "reviewRound");
  assert.equal(decision.action.abstract, false);
  assert.ok(decision.target);
  assert.deepEqual(
    decision.target.edges.map(({ action }) => [
      action.step.elementId,
      action.step.reviewCount,
      action.abstract,
    ]),
    [
      ["reviewOrder", 1, true],
      ["reviewOrder", 2, true],
      ["reviewOrder", 3, true],
    ],
  );
});
