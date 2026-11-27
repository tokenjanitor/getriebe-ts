import assert from "node:assert/strict";
import {
  BPMN_NAMESPACE,
  EXTENSION_NAMESPACE,
  importBpmn,
} from "@getriebe/bpmn";
import { EXPRESSION_LANGUAGE } from "@getriebe/expressions";
import { test } from "vitest";

const start = '<bpmn:startEvent id="start"/>';
const end = '<bpmn:endEvent id="end"/>';

function document(
  body: string,
  roots = "",
  language = EXPRESSION_LANGUAGE,
): string {
  return `<bpmn:definitions xmlns:bpmn="${BPMN_NAMESPACE}" xmlns:other="urn:external"
        xmlns:tns="urn:example" xmlns:getriebe="${EXTENSION_NAMESPACE}"
        xmlns:xs="http://www.w3.org/2001/XMLSchema"
        xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
        expressionLanguage="${language}" targetNamespace="urn:example">
      ${roots}
      <bpmn:process isExecutable="true" id="purchase">${body}</bpmn:process>
    </bpmn:definitions>`;
}

function flow(
  id: string,
  source: string,
  target: string,
  condition?: string,
): string {
  const expr =
    condition === undefined
      ? ""
      : `<bpmn:conditionExpression>${condition}</bpmn:conditionExpression>`;
  return `<bpmn:sequenceFlow id="${id}" sourceRef="${source}" targetRef="${target}">${expr}</bpmn:sequenceFlow>`;
}

function gateway(id: string, kind: "parallel" | "exclusive"): string {
  return `<bpmn:${kind}Gateway id="${id}"/>`;
}

function simple(roots?: string): string {
  return document(start + end + flow("sequence", "start", "end"), roots);
}

test("imports personal assignment in both BPMN formal-expression serializations", () => {
  const roots =
    '<bpmn:itemDefinition id="PersonId" structureRef="xs:string"/><bpmn:resource id="reviewers"/>';
  const performer =
    "<bpmn:humanPerformer><bpmn:resourceAssignmentExpression><bpmn:formalExpression>recipient</bpmn:formalExpression></bpmn:resourceAssignmentExpression></bpmn:humanPerformer>";
  const role =
    "<bpmn:potentialOwner><bpmn:resourceRef>reviewers</bpmn:resourceRef></bpmn:potentialOwner>";
  const make = (assignment: string) =>
    document(
      `<bpmn:dataObject id="recipient" itemSubjectRef="PersonId"/>${start}<bpmn:userTask id="review">${assignment}</bpmn:userTask>${end}${flow("in", "start", "review")}${flow("out", "review", "end")}`,
      roots,
    );
  for (const assignment of [performer, performer + role]) {
    const result = importBpmn(make(assignment));
    assert.equal(result.status, "valid", JSON.stringify(result));
    const task = result.model.nodes.find((node) => node.id === "review");
    assert.equal(task?.kind, "userTask");
    assert.equal(task.recipientField, "recipient");
    assert.equal(
      task.resourceId,
      assignment.includes("potentialOwner") ? "reviewers" : undefined,
    );
    assert.ok(
      result.model.requiredCapabilities.includes("personal-assignment"),
    );
  }
  const alternate = make(performer + role)
    .replace(
      "xmlns:xs=",
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xs=',
    )
    .replace(
      "<bpmn:formalExpression>",
      '<bpmn:expression xsi:type="bpmn:tFormalExpression">',
    )
    .replace("</bpmn:formalExpression>", "</bpmn:expression>");
  assert.equal(importBpmn(alternate).status, "valid");
  assertInvalid(
    make(performer.replace(">recipient<", ">unknown<")),
    "invalid-expression",
  );
  assertInvalid(
    make(performer.replace(">recipient<", '>"anna"<')),
    "invalid-human-performer",
  );
  assertInvalid(make(""), "missing-task-assignment");
  assertInvalid(make(performer + performer), "invalid-human-performer");
});

function assertInvalid(xml: string, code: string, id?: string): void {
  const result = importBpmn(xml);
  assert.equal(result.status, "invalid", JSON.stringify(result));
  assert.ok(
    result.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === code &&
        (id === undefined || diagnostic.elementId === id),
    ),
    JSON.stringify(result.diagnostics),
  );
}

function xor(outgoing: readonly string[], condition = "true"): string {
  const refs = outgoing
    .map((id) => `<bpmn:outgoing>${id}</bpmn:outgoing>`)
    .join("");
  return (
    start +
    end +
    '<bpmn:endEvent id="endSecond"/><bpmn:endEvent id="fallbackEnd"/>' +
    `<bpmn:exclusiveGateway id="choice" default="fallback">${refs}</bpmn:exclusiveGateway>` +
    flow("toChoice", "start", "choice") +
    flow("first", "choice", "end", condition) +
    flow("second", "choice", "endSecond", "true") +
    flow("fallback", "choice", "fallbackEnd")
  );
}

test("imports exactly one executable process and retains the original XML", () => {
  const xml = simple(
    '<bpmndi:BPMNDiagram id="drawing"/><bpmn:process id="illustration" isExecutable="false"/>',
  );
  const result = importBpmn(xml, {
    availableCapabilities: new Set(["sequence"]),
  });
  assert.equal(result.status, "valid", JSON.stringify(result));
  assert.deepEqual(result.model, {
    originalXml: xml,
    processId: "purchase",
    targetNamespace: "urn:example",
    hasDiagram: true,
    nodes: [
      { id: "start", kind: "start" },
      { id: "end", kind: "end" },
    ],
    flows: [{ id: "sequence", source: "start", target: "end" }],
    requiredCapabilities: ["sequence"],
    resources: [],
    fields: {},
  });
  const noDiagram = importBpmn(simple());
  assert.equal(noDiagram.status, "valid");
  assert.equal(noDiagram.model.hasDiagram, false);
});

test("malformed XML, document types, wrong namespaces and duplicate process IDs are diagnosed", () => {
  assertInvalid("<bpmn:definitions>", "invalid-xml");
  assertInvalid(`<!DOCTYPE bpmn:definitions>${simple()}`, "xml-doctype");
  assertInvalid(
    simple().replace(BPMN_NAMESPACE, "urn:not-bpmn"),
    "invalid-bpmn-root",
  );
  assertInvalid(
    simple().replace('isExecutable="true"', 'isExecutable="false"'),
    "invalid-process-count",
  );
  assertInvalid(
    simple('<bpmn:process id="alsoExecutable" isExecutable="true"/>'),
    "invalid-process-count",
  );
  assertInvalid(simple('<bpmn:resource id="start"/>'), "duplicate-id", "start");
  assertInvalid(
    simple().replaceAll('"start"', '"0start"'),
    "invalid-id",
    "0start",
  );
});

test("exclusive routing preserves non-default order and checks executable expressions", () => {
  for (const refs of [[], ["fallback", "first", "second"]]) {
    const xml = document(xor(refs));
    const result = importBpmn(xml);
    assert.equal(result.status, "valid", JSON.stringify(result));
    const flows = result.model.flows
      .filter(({ source }) => source === "choice")
      .map(({ id }) => id);
    assert.deepEqual(flows, ["first", "second", "fallback"]);
    assert.deepEqual(result.model.requiredCapabilities, [
      "expressions",
      "sequence",
      "xor",
    ]);
    const rejected = importBpmn(xml, {
      availableCapabilities: new Set(["sequence"]),
    });
    assert.equal(rejected.status, "invalid");
    assert.ok(
      rejected.diagnostics.every(({ code }) => code === "missing-capability"),
    );
  }
  assertInvalid(
    document(xor(["first", "fallback"])),
    "inconsistent-flow-references",
    "choice",
  );
  assertInvalid(
    document(xor(["second", "first", "fallback"])),
    "ambiguous-xor-order",
    "choice",
  );
  assertInvalid(
    document(xor([])).replace(
      `expressionLanguage="${EXPRESSION_LANGUAGE}"`,
      "",
    ),
    "unsupported-expression-language",
    "first",
  );
  assertInvalid(
    document(xor([], "missing = true")),
    "invalid-expression",
    "first",
  );
  assertInvalid(document(xor([], "42")), "invalid-expression", "first");
  const override = document(xor([])).replace(
    "<bpmn:conditionExpression>",
    '<bpmn:conditionExpression language="urn:unknown">',
  );
  assertInvalid(override, "unsupported-expression-language", "first");
});

test("checks nested matched gateways and rejects mixed or crossing regions", () => {
  const nodes =
    start +
    end +
    gateway("fork", "parallel") +
    gateway("join", "parallel") +
    gateway("choose", "exclusive") +
    gateway("merge", "exclusive") +
    gateway("middle", "exclusive");
  const edges =
    flow("f1", "start", "fork") +
    flow("f2", "fork", "choose") +
    flow("f3", "fork", "join") +
    flow("f4", "choose", "merge", "true") +
    flow("f5", "choose", "middle", "false") +
    flow("f6", "middle", "merge") +
    flow("f7", "merge", "join") +
    flow("f8", "join", "end");
  const xml = document(nodes + edges);
  const result = importBpmn(xml);
  assert.equal(result.status, "valid", JSON.stringify(result));
  assertInvalid(
    xml.replace('parallelGateway id="join"', 'exclusiveGateway id="join"'),
    "unmatched-gateway",
    "fork",
  );
  assertInvalid(
    xml.replace(
      '"f3" sourceRef="fork" targetRef="join"',
      '"f3" sourceRef="fork" targetRef="middle"',
    ),
    "unmatched-gateway",
    "fork",
  );
});

test("structured loops require an activity and retain standard loop metadata", () => {
  const userTask = `<bpmn:userTask id="review">
    <bpmn:potentialOwner><bpmn:resourceRef>tns:reviewers</bpmn:resourceRef></bpmn:potentialOwner>
    <bpmn:standardLoopCharacteristics testBefore="true" loopMaximum="3">
      <bpmn:loopCondition>false</bpmn:loopCondition>
    </bpmn:standardLoopCharacteristics></bpmn:userTask>`;
  const nodes = `${start + end + gateway("merge", "exclusive")}<bpmn:exclusiveGateway id="again" default="exit"/>${userTask}`;
  const edges =
    flow("f1", "start", "merge") +
    flow("f2", "merge", "again") +
    flow("repeat", "again", "review", "true") +
    flow("back", "review", "merge") +
    flow("exit", "again", "end");
  const xml = document(
    nodes + edges,
    '<bpmn:resource id="reviewers" name="Reviewers"/>',
  );
  const result = importBpmn(xml);
  assert.equal(result.status, "valid", JSON.stringify(result));
  assert.ok(result.model.requiredCapabilities.includes("graph-loop"));
  assert.deepEqual(
    result.model.nodes.find(({ id }) => id === "review"),
    {
      kind: "userTask",
      id: "review",
      resourceId: "reviewers",
      inputs: [],
      outputs: [],
      loop: {
        testBefore: true,
        maximum: 3,
        condition: { source: "false", language: EXPRESSION_LANGUAGE },
      },
    },
  );
  assertInvalid(
    xml.replace("tns:reviewers", "other:reviewers"),
    "invalid-resource-reference",
    "review",
  );
  assertInvalid(
    xml.replace('loopMaximum="3"', 'loopMaximum="0"'),
    "invalid-loop-maximum",
    "review",
  );
  assertInvalid(
    xml.replace(userTask, gateway("review", "exclusive")),
    "taskless-cycle",
  );
});

test("imports typed direct I/O and a namespaced service handler", () => {
  const typed =
    '<bpmn:dataObject id="amount" itemSubjectRef="Amount"/><bpmn:property id="approved" itemSubjectRef="Flag"/>';
  const service = `<bpmn:serviceTask id="evaluate" getriebe:handler="approval-policy">
    <bpmn:ioSpecification>
      <bpmn:dataInput id="amountInput" name="invoice" itemSubjectRef="Amount"/>
      <bpmn:dataOutput id="approvalOutput" name="accepted" itemSubjectRef="Flag"/>
      <bpmn:inputSet><bpmn:dataInputRefs>amountInput</bpmn:dataInputRefs></bpmn:inputSet>
      <bpmn:outputSet><bpmn:dataOutputRefs>approvalOutput</bpmn:dataOutputRefs></bpmn:outputSet>
    </bpmn:ioSpecification>
    <bpmn:dataInputAssociation><bpmn:sourceRef>amount</bpmn:sourceRef><bpmn:targetRef>amountInput</bpmn:targetRef></bpmn:dataInputAssociation>
    <bpmn:dataOutputAssociation><bpmn:sourceRef>approvalOutput</bpmn:sourceRef><bpmn:targetRef>approved</bpmn:targetRef></bpmn:dataOutputAssociation>
    </bpmn:serviceTask>`;
  const xml = document(
    start +
      end +
      typed +
      service +
      flow("f1", "start", "evaluate") +
      flow("f2", "evaluate", "end"),
    '<bpmn:itemDefinition id="Amount" structureRef="xs:decimal"/><bpmn:itemDefinition id="Flag" structureRef="xs:boolean"/>',
  );
  const result = importBpmn(xml);
  assert.equal(result.status, "valid", JSON.stringify(result));
  assert.deepEqual(result.model.fields, {
    amount: "decimal",
    approved: "boolean",
  });
  assert.deepEqual(result.model.nodes[2], {
    id: "evaluate",
    kind: "serviceTask",
    handler: "approval-policy",
    inputs: [{ name: "invoice", kind: "decimal", source: "amount" }],
    outputs: [{ name: "accepted", kind: "boolean", target: "approved" }],
  });
  assertInvalid(
    xml.replace("xs:decimal", "xs:float"),
    "unsupported-data-type",
    "Amount",
  );
  assertInvalid(
    xml.replace('getriebe:handler="approval-policy"', 'operationRef="remote"'),
    "unsupported-attribute",
    "evaluate",
  );
  assertInvalid(
    xml.replace("<bpmn:targetRef>approved", "<bpmn:targetRef>amount"),
    "invalid-data-association",
    "evaluate",
  );
});

test("reports unsupported executable elements and unreachable nodes", () => {
  assertInvalid(
    simple().replace(
      end,
      '<bpmn:endEvent id="end"><bpmn:terminateEventDefinition/></bpmn:endEvent>',
    ),
    "unsupported-element",
    "end",
  );
  assertInvalid(
    simple().replace(end, '<bpmn:task id="end"/>'),
    "unsupported-element",
    "end",
  );
  assertInvalid(
    simple().replace(
      end,
      end +
        gateway("unreached", "exclusive") +
        flow("self", "unreached", "unreached"),
    ),
    "unreachable-node",
    "unreached",
  );
  assertInvalid(
    simple().replace(end, end + flow("alsoSequence", "start", "end")),
    "duplicate-flow-edge",
    "sequence",
  );
});

test("permits early XOR ends and parallel branches that all end separately", () => {
  const anotherEnd = '<bpmn:endEvent id="anotherEnd"/>';
  const thirdEnd = '<bpmn:endEvent id="thirdEnd"/>';
  const fork = gateway("fork", "parallel");
  const choice = gateway("choice", "exclusive");
  const alternatives =
    flow("choose1", "choice", "anotherEnd", "true") +
    flow("choose2", "choice", "thirdEnd", "false");
  const unjoined = document(
    start +
      end +
      anotherEnd +
      thirdEnd +
      fork +
      choice +
      flow("f1", "start", "fork") +
      flow("left", "fork", "end") +
      flow("right", "fork", "choice") +
      alternatives,
  );
  assert.equal(importBpmn(unjoined).status, "valid");

  const merge = gateway("merge", "exclusive");
  const intermediate = gateway("intermediate", "exclusive");
  const joined = document(
    start +
      end +
      anotherEnd +
      choice +
      merge +
      intermediate +
      flow("f1", "start", "choice") +
      flow("early", "choice", "anotherEnd", "false") +
      flow("left", "choice", "merge", "true") +
      flow("right", "choice", "intermediate", "true") +
      flow("middle", "intermediate", "merge") +
      flow("done", "merge", "end"),
  );
  assert.equal(importBpmn(joined).status, "valid");
});
