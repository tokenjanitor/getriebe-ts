import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importBpmn } from "@getriebe/bpmn";
import { checkModelBehavior, deploymentDecision } from "@getriebe/model-check";
import { test } from "vitest";

function readModel(xml: string) {
  const parsed = importBpmn(xml);
  assert.equal(parsed.status, "valid", JSON.stringify(parsed));
  return parsed.model;
}

const directory = new URL("../../../apps/server/examples/", import.meta.url);
const caller = readModel(
  readFileSync(new URL("call-request.bpmn", directory), "utf8"),
);
const target = readFileSync(new URL("call-review.bpmn", directory), "utf8");

test("requires a bound target and identifies a blocked route inside it", () => {
  const undecidable = checkModelBehavior(caller);
  assert.equal(undecidable.closed, false);
  assert.ok(
    undecidable.behavioralChecks.every(
      ({ result }) => result === "not_checked",
    ),
  );

  const blocked = readModel(
    target
      .replace(
        "<bpmn:definitions ",
        '<bpmn:definitions expressionLanguage="https://tokenjanitor.github.io/getriebe/languages/expression/v1" ',
      )
      .replace(
        '<bpmn:endEvent id="End" />',
        '<bpmn:exclusiveGateway id="Route" /><bpmn:endEvent id="End" /><bpmn:endEvent id="Other" />',
      )
      .replace(
        'sourceRef="Check" targetRef="End"',
        'sourceRef="Check" targetRef="Route"',
      )
      .replace(
        "</bpmn:process>",
        `
    <bpmn:sequenceFlow id="GoOne" sourceRef="Route" targetRef="End"><bpmn:conditionExpression>false</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="GoTwo" sourceRef="Route" targetRef="Other"><bpmn:conditionExpression>false</bpmn:conditionExpression></bpmn:sequenceFlow>
  </bpmn:process>`,
      ),
  );
  const report = checkModelBehavior(
    caller,
    { maxStates: 50 },
    (call, callerVersion) => {
      assert.equal(call.id, "CallReview");
      assert.equal(callerVersion, undefined);
      return { versionId: "bound-review", model: blocked };
    },
  );
  assert.deepEqual(report.targetVersionIds, ["bound-review"]);
  const route = report.behavioralChecks.find(
    ({ property }) => property === "xor-route-coverage",
  );
  assert.equal(route?.limits.maxStates, 50);
  assert.equal(route?.result, "violated");
  assert.equal(route?.counterexample?.elementId, "Route");
  assert.equal(route?.counterexample?.modelVersionId, "bound-review");
  assert.equal(route?.counterexample?.scopeId, "CallReview");
  const step = route?.counterexample?.steps.find(
    ({ elementId }) => elementId === "CallReview",
  );
  assert.equal(step?.outcome, "scope-entered");
  assert.equal(
    route?.counterexample?.steps.some(
      ({ outcome }) => outcome === "scope-completed",
    ),
    false,
  );
  assert.ok(
    deploymentDecision("valid", report).diagnostics.some(
      ({ modelVersionId }) => modelVersionId === "bound-review",
    ),
  );
});
