import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { bpmnNodes, importBpmn } from "./src/index.js";

const xml = readFileSync(
  new URL("./fixtures/confirmation-reminder.bpmn", import.meta.url),
  "utf8",
);

test("imports the intermediate timer and both End Event types distinctly", () => {
  const imported = importBpmn(xml);
  assert.equal(imported.status, "valid", JSON.stringify(imported));
  const nodes = [...bpmnNodes(imported.model)];
  const timer = nodes.find(({ id }) => id === "reminderTimer");
  assert.equal(timer?.kind, "intermediateTimer");
  assert.equal(timer.durationMs, 30_000);
  assert.equal(
    nodes.find(({ id }) => id === "confirmed")?.kind,
    "terminateEnd",
  );
  assert.equal(nodes.find(({ id }) => id === "reminded")?.kind, "end");
  assert.ok(imported.model.requiredCapabilities.includes("intermediate-timer"));
  assert.ok(imported.model.requiredCapabilities.includes("terminate-end"));
});

test("rejects non-fixed or non-positive waits and root-level termination", () => {
  for (const duration of ["PT0S", "P1M", "PT-1S", "PT0.0001S"]) {
    const imported = importBpmn(xml.replace("PT30S", duration));
    assert.equal(imported.status, "invalid");
    assert.ok(
      imported.diagnostics.some(
        ({ code, elementId }) =>
          code === "invalid-timer-duration" && elementId === "reminderTimer",
      ),
    );
  }
  const imported = importBpmn(
    xml.replace(
      '<bpmn:endEvent id="done" />',
      '<bpmn:endEvent id="done"><bpmn:terminateEventDefinition /></bpmn:endEvent>',
    ),
  );
  assert.equal(imported.status, "invalid");
  assert.ok(
    imported.diagnostics.some(({ code }) => code === "unsupported-element"),
  );
});
