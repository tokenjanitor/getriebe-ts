import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bpmnNodes, importBpmn } from "@getriebe/bpmn";
import { test } from "vitest";

const xml = readFileSync(
  new URL("./fixtures/embedded-parallel-ends.bpmn", import.meta.url),
  "utf8",
);

test("keeps embedded scope graphs and collects their capabilities", () => {
  const imported = importBpmn(xml);
  assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
  const { model } = imported;
  assert.deepEqual(
    model.nodes.map(({ id }) => id),
    ["submitted", "reviewRound", "reviewResult", "done"],
  );
  const subprocess = model.nodes.find(({ id }) => id === "reviewRound");
  assert.equal(subprocess?.kind, "subProcess");
  const { scope } = subprocess;
  assert.deepEqual(
    scope.nodes.filter(({ kind }) => kind === "end").map(({ id }) => id),
    ["budgetChecked", "purchasingChecked"],
  );
  assert.deepEqual(model.requiredCapabilities, [
    "and",
    "embedded-subprocess",
    "sequence",
    "user-task",
  ]);
  assert.equal([...bpmnNodes(model)].length, 10);
  const unsupported = importBpmn(xml, {
    availableCapabilities: new Set(["and", "sequence", "user-task"]),
  });
  assert.equal(unsupported.status, "invalid");
  assert.deepEqual(
    unsupported.diagnostics.map(({ code }) => code),
    ["missing-capability"],
  );
});

test.each([
  [
    "a flow targeting the parent graph",
    xml.replace('targetRef="purchasingChecked"', 'targetRef="reviewResult"'),
    "invalid-flow-reference",
    "finishPurchasing",
    "reviewRound",
  ],
  [
    "a flow targeting the child graph",
    xml.replace('targetRef="reviewRound"', 'targetRef="roundStarted"'),
    "invalid-flow-reference",
    "startRound",
    undefined,
  ],
  [
    "a missing internal start",
    xml.replace('<bpmn:startEvent id="roundStarted" />', ""),
    "invalid-start-count",
    "reviewRound",
    "reviewRound",
  ],
  [
    "two internal starts",
    xml.replace(
      '<bpmn:startEvent id="roundStarted" />',
      '<bpmn:startEvent id="roundStarted" /><bpmn:startEvent id="extraStart" />',
    ),
    "invalid-start-count",
    "reviewRound",
    "reviewRound",
  ],
  [
    "a missing internal end",
    xml.replace(
      /<bpmn:endEvent id="(?:budgetChecked|purchasingChecked)"[^>]*\/>/gu,
      "",
    ),
    "missing-end",
    "reviewRound",
    "reviewRound",
  ],
  [
    "a Sub-Process I/O specification",
    xml.replace(
      'name="Review round">',
      'name="Review round"><bpmn:ioSpecification/>',
    ),
    "unsupported-element",
    "reviewRound",
    "reviewRound",
  ],
  [
    "a Standard Loop on the Sub-Process",
    xml.replace(
      'name="Review round">',
      'name="Review round"><bpmn:standardLoopCharacteristics/>',
    ),
    "unsupported-element",
    "reviewRound",
    "reviewRound",
  ],
  [
    "an Event Sub-Process",
    xml.replace(
      'name="Review round">',
      'name="Review round" triggeredByEvent="true">',
    ),
    "unsupported-event-subprocess",
    "reviewRound",
    "reviewRound",
  ],
  [
    "an unsupported Message End Event",
    xml.replace(
      '<bpmn:endEvent id="budgetChecked" name="Budget checked" />',
      '<bpmn:endEvent id="budgetChecked"><bpmn:messageEventDefinition/></bpmn:endEvent>',
    ),
    "unsupported-element",
    "budgetChecked",
    "reviewRound",
  ],
  [
    "an unreachable internal cycle",
    xml.replace(
      "</bpmn:subProcess>",
      '<bpmn:parallelGateway id="isolatedA"/><bpmn:parallelGateway id="isolatedB"/><bpmn:sequenceFlow id="isolatedAB" sourceRef="isolatedA" targetRef="isolatedB"/><bpmn:sequenceFlow id="isolatedBA" sourceRef="isolatedB" targetRef="isolatedA"/></bpmn:subProcess>',
    ),
    "unreachable-node",
    "isolatedA",
    "reviewRound",
  ],
] as const)(
  "rejects %s at its BPMN location",
  (_description, changed, code, elementId, scopeId) => {
    const imported = importBpmn(changed);
    assert.equal(imported.status, "invalid");
    assert.ok(
      imported.diagnostics.some(
        (item) =>
          item.code === code &&
          item.elementId === elementId &&
          item.scopeId === scopeId &&
          item.line !== undefined,
      ),
      JSON.stringify(imported.diagnostics),
    );
  },
);

test("rejects a write in a parallel scope to data read by a nested review", () => {
  const xml = readFileSync(
    new URL(
      "../../apps/server/test/fixtures/nested-review-with-evidence.bpmn",
      import.meta.url,
    ),
    "utf8",
  );
  const changed = xml
    .replace(
      'name="note" itemSubjectRef="ReviewKind"',
      'name="note" itemSubjectRef="OrderAmount"',
    )
    .replace(
      "<bpmn:targetRef>evidenceNote</bpmn:targetRef>",
      "<bpmn:targetRef>amount</bpmn:targetRef>",
    );
  const result = importBpmn(changed);
  assert.equal(result.status, "invalid");
  assert.ok(
    result.diagnostics.some(
      ({ code, elementId, scopeId }) =>
        code === "concurrent-multi-instance-input-write" &&
        elementId === "checkEvidence" &&
        scopeId === "evidenceRound",
    ),
    JSON.stringify(result),
  );
});
