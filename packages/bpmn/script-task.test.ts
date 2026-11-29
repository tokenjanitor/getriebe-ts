import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  EXPRESSION_LANGUAGE,
  EXPRESSION_SCRIPT_FORMAT,
} from "@getriebe/expressions";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { test } from "vitest";
import { findBpmnNode, importBpmn } from "./src/index.ts";

const xml = readFileSync(
  new URL("./fixtures/script-task.bpmn", import.meta.url),
  "utf8",
);

test("round-trips the standard Script Task fields and typed bindings", () => {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const serialized = new XMLSerializer().serializeToString(document);
  const imported = importBpmn(serialized);
  assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
  assert.ok(
    imported.model.requiredCapabilities.includes("script-task-expression"),
  );
  assert.deepEqual(findBpmnNode(imported.model, "evaluateVotes"), {
    id: "evaluateVotes",
    kind: "scriptTask",
    scriptFormat: EXPRESSION_SCRIPT_FORMAT,
    script: "all(reviewVotes)",
    inputs: [{ name: "reviewVotes", kind: "boolean-list", source: "votes" }],
    outputs: [{ name: "approval", kind: "boolean", target: "approved" }],
  });
});

test.each([
  [
    EXPRESSION_SCRIPT_FORMAT,
    EXPRESSION_LANGUAGE,
    "unsupported-script-format",
    /Unsupported Script Task format/,
  ],
  [
    ` scriptFormat="${EXPRESSION_SCRIPT_FORMAT}"`,
    "",
    "missing-attribute",
    /scriptFormat/,
  ],
  ["all(reviewVotes)", "", "invalid-script", /nonempty inline script/],
  ["all(reviewVotes)", "all(", "invalid-script", /syntax/i],
  ["all(reviewVotes)", "all(votes)", "invalid-script", /votes/],
  [
    "all(reviewVotes)",
    "reviewVotes",
    "invalid-script",
    /Expected expression of type boolean, got boolean-list/,
  ],
  [
    "<bpmn:sourceRef>votes</bpmn:sourceRef>",
    "<bpmn:sourceRef>approved</bpmn:sourceRef>",
    "invalid-data-association",
    /same type/,
  ],
  [
    "<bpmn:targetRef>approved</bpmn:targetRef>",
    "<bpmn:targetRef>votes</bpmn:targetRef>",
    "invalid-script-ports",
    /one bound Data Output/,
  ],
] as const)(
  "rejects invalid Script Task markup at its BPMN element (%s)",
  (before, after, expected, message) => {
    const imported = importBpmn(xml.replace(before, after));
    assert.equal(imported.status, "invalid");
    assert.ok(
      imported.diagnostics.some(
        ({ code, elementId, message: detail }) =>
          code === expected &&
          elementId === "evaluateVotes" &&
          message.test(detail),
      ),
      JSON.stringify(imported.diagnostics),
    );
  },
);
