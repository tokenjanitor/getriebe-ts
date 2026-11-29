import assert from "node:assert/strict";
import type { BpmnFlow, BpmnModel, BpmnNode, BpmnScope } from "@getriebe/bpmn";
import { checkModelBehavior } from "@getriebe/model-check";
import { test } from "vitest";
import { expandCalls } from "../src/calls.js";
import { compile } from "../src/compile.js";
import { explore } from "../src/explore.js";

const code = "REVIEW_NOT_AVAILABLE";
const flow = (source: string, target: string): BpmnFlow => ({
  id: `${source}-to-${target}`,
  source,
  target,
});
const call = (id: string, processId: string): BpmnNode => ({
  id,
  kind: "callActivity",
  target: { targetNamespace: "urn:example", processId },
  inputs: [],
  outputs: [],
  importLocation: `${processId}.bpmn`,
});
const wait = (id: string): BpmnNode => ({
  id,
  kind: "userTask",
  inputs: [],
  outputs: [],
});
const boundary = (
  id: string,
  attachedTo: string,
  errorCode: string,
): BpmnNode => ({ id, attachedTo, errorCode, kind: "boundaryError" });
function model(
  processId: string,
  nodes: BpmnNode[],
  flows: BpmnFlow[],
): BpmnModel {
  return {
    processId,
    targetNamespace: "urn:example",
    nodes,
    flows,
    fields: {},
    originalXml: "",
    hasDiagram: false,
    resources: [],
    requiredCapabilities: ["bpmn-error"],
  };
}

test("explores the nearest exact handler once and preserves unrelated tokens", () => {
  const leaf = model(
    "Leaf",
    [
      { id: "LeafStart", kind: "start" },
      { id: "Throw", kind: "errorEnd", errorCode: code },
    ],
    [flow("LeafStart", "Throw")],
  );
  for (const [innerCode, outerCode, wanted] of [
    [code, code, "InnerCatch"],
    ["OTHER", code, "OuterCatch"],
    ["OTHER", "MISMATCH", undefined],
  ] as const) {
    const embedded: BpmnScope = {
      fields: {},
      nodes: [
        { id: "NestedStart", kind: "start" },
        call("Inner", "Leaf"),
        boundary("InnerCatch", "Inner", innerCode),
        { id: "InnerEnd", kind: "end" },
        { id: "InnerRecovered", kind: "end" },
      ],
      flows: [
        flow("NestedStart", "Inner"),
        flow("Inner", "InnerEnd"),
        flow("InnerCatch", "InnerRecovered"),
      ],
    };
    const middle = model(
      "Middle",
      [
        { id: "MiddleStart", kind: "start" },
        { id: "Nested", kind: "subProcess", scope: embedded },
        { id: "MiddleEnd", kind: "end" },
      ],
      [flow("MiddleStart", "Nested"), flow("Nested", "MiddleEnd")],
    );
    const root = model(
      "Root",
      [
        { id: "Start", kind: "start" },
        { id: "Split", kind: "and" },
        call("Outer", "Middle"),
        boundary("OuterCatch", "Outer", outerCode),
        wait("Unrelated"),
        { id: "RootEnd", kind: "end" },
        { id: "OuterRecovered", kind: "end" },
        { id: "OtherEnd", kind: "end" },
      ],
      [
        flow("Start", "Split"),
        flow("Split", "Outer"),
        flow("Split", "Unrelated"),
        flow("Outer", "RootEnd"),
        flow("OuterCatch", "OuterRecovered"),
        flow("Unrelated", "OtherEnd"),
      ],
    );
    function resolve(node: {
      readonly target: { readonly processId: string };
    }) {
      return node.target.processId === "Middle"
        ? { versionId: "middle-v1", model: middle }
        : { versionId: "leaf-v1", model: leaf };
    }
    const expanded = expandCalls(root, resolve);
    const limits = { maxStates: 100, maxTransitions: 200, maxLiveTokens: 16 };
    const search = explore(
      compile(expanded.model, limits.maxLiveTokens),
      limits,
    );
    const throws = search.states.flatMap(({ edges }) =>
      edges.filter(
        ({ action }) =>
          action.step.outcome === "error-caught" ||
          action.step.outcome === "error-unhandled",
      ),
    );
    assert.equal(search.closed, true);
    assert.ok(throws.length > 0);
    for (const { action, target } of throws) {
      const step = expanded.publicStep(action.step);
      assert.equal(step.handlerElementId, wanted);
      assert.equal(step.modelVersionId, "leaf-v1");
      assert.equal(step.errorCode, code);
      assert.equal(
        step.handlerVersionId,
        wanted === "InnerCatch" ? "middle-v1" : undefined,
      );
      assert.ok(target);
      assert.equal(
        target.edges.some(({ action }) => action.step.errorCode !== undefined),
        false,
      );
    }
    assert.equal(
      throws.some(
        ({ target }) => target?.marking.count("flow:Split-to-Unrelated") === 1,
      ),
      wanted !== undefined,
    );
    assert.equal(checkModelBehavior(root, limits, resolve).closed, true);
    assert.equal(
      checkModelBehavior(root, { ...limits, maxStates: 1 }, resolve).closed,
      false,
    );
  }
});
