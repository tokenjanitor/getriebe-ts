import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DmnModdle } from "dmn-moddle";
import { test } from "vitest";
import {
  checkDecisionInterchange,
  findBpmnNode,
  importBpmn,
} from "./src/index.ts";

const xml = readFileSync(
  new URL("./fixtures/business-rule-task.bpmn", import.meta.url),
  "utf8",
);

test("imports typed BPMN bindings and round-trips the DMN table through moddle", async () => {
  const imported = importBpmn(xml);
  assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
  assert.ok(imported.model.requiredCapabilities.includes("business-rule-task"));
  assert.deepEqual(await checkDecisionInterchange(imported.model.nodes), []);
  const node = findBpmnNode(imported.model, "determineReviews");
  assert.equal(node?.kind, "businessRuleTask");
  assert.deepEqual(node.inputs, [
    { name: "amount", kind: "decimal", source: "amount" },
  ]);
  assert.deepEqual(node.outputs, [
    { name: "reviewKinds", kind: "string-list", target: "reviewKinds" },
  ]);
  const moddle = new DmnModdle();
  const parsed = await moddle.fromXML(node.decision.xml, "dmn:Definitions", {
    lax: false,
  });
  assert.deepEqual(parsed.warnings, []);
  const saved = await moddle.toXML(parsed.rootElement);
  const roundTrip = importBpmn(xml.replace(node.decision.xml, () => saved.xml));
  assert.equal(
    roundTrip.status,
    "valid",
    JSON.stringify(roundTrip.diagnostics),
  );
  const restored = findBpmnNode(roundTrip.model, node.id);
  assert.equal(restored?.kind, "businessRuleTask");
  assert.deepEqual(restored.decision.rules, node.decision.rules);
});

test("validates contiguous intervals independently of XML row order", () => {
  const third =
    '<rule id="middleReviews"><inputEntry><text>[5000..10000)</text></inputEntry><outputEntry><text>["budget"]</text></outputEntry></rule>';
  const result = importBpmn(
    xml
      .replace("&lt; 10000", "&lt; 5000")
      .replace("</decisionTable>", `${third}</decisionTable>`),
  );
  assert.equal(result.status, "valid", JSON.stringify(result.diagnostics));
});

test.each([
  ['hitPolicy="UNIQUE"', 'hitPolicy="FIRST"', /Unique hit policy/],
  ["&gt;= 10000", "&gt; 10000", /Rule extendedReviews: Coverage has a gap/],
  [
    "&lt; 10000",
    "&lt;= 10000",
    /Rule extendedReviews: Interval overlaps rule standardReviews/,
  ],
  ["&lt; 10000", "&lt; amount", /Rule standardReviews: Expected an interval/],
  ["&lt; 10000", "&lt; 10000, &gt; 10000", /Rule standardReviews:/],
  [
    '["budget", "einkauf"]',
    '["budget", 7]',
    /Rule standardReviews: Expected a literal list of strings/,
  ],
  ["<text>amount</text>", "<text>other</text>", /must match the task's bound/],
  [
    'name="reviewKinds" typeRef="ReviewKindList"',
    'name="reviewKinds" typeRef="string"',
    /typed as a local string collection/,
  ],
  ['id="extendedReviews"', 'id="standardReviews"', /Duplicate XML ID/],
])("rejects invalid decision XML (%s → %s)", (before, after, message) => {
  const result = importBpmn(xml.replace(before, after));
  assert.equal(result.status, "invalid");
  assert.ok(
    result.diagnostics.some(
      ({ code, elementId, message: detail }) =>
        code === "invalid-decision-table" &&
        elementId === "determineReviews" &&
        message.test(detail),
    ),
    JSON.stringify(result.diagnostics),
  );
});
