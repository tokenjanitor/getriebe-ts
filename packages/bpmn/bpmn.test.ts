import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

const timerFixture = readFileSync(
  new URL("./fixtures/interrupting-timer.bpmn", import.meta.url),
  "utf8",
);
const timerLiteral = '"P1DT12H0.001S"';

test("validates parallel review bindings and rejects unsupported variants", () => {
  const xml = readFileSync(
    new URL(
      "../../apps/server/examples/order-approval-with-parallel-reviews.bpmn",
      import.meta.url,
    ),
    "utf8",
  );
  const imported = importBpmn(xml);
  assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
  assert.ok(
    imported.model.requiredCapabilities.includes("parallel-multi-instance"),
  );
  const review = imported.model.nodes.find(({ id }) => id === "reviewOrder");
  assert.equal(review?.kind, "userTask");
  assert.deepEqual(review.multiInstance?.roleByItem, {
    budget: "budget-reviewer",
    einkauf: "purchasing-reviewer",
    compliance: "compliance-reviewer",
  });
  for (const [attribute, sequential] of [
    ["", undefined],
    ['isSequential="false"', undefined],
    ['isSequential="true"', true],
  ] as const) {
    const variant = importBpmn(xml.replace('isSequential="false"', attribute));
    assert.equal(variant.status, "valid", JSON.stringify(variant.diagnostics));
    const member = variant.model.nodes.find(({ id }) => id === "reviewOrder");
    assert.equal(member?.kind, "userTask");
    assert.equal(member.multiInstance?.sequential, sequential);
    assert.deepEqual(
      member.multiInstance?.roleByItem,
      review.multiInstance?.roleByItem,
    );
  }
  assertInvalid(
    xml.replace(
      '"compliance", "compliance-reviewer"',
      '"budget", "compliance-reviewer"',
    ),
    "invalid-multi-instance-role",
  );
  assertInvalid(
    xml.replace(
      '"compliance", "compliance-reviewer"',
      '"compliance", "unknown-reviewer"',
    ),
    "invalid-multi-instance-role",
  );
  assertInvalid(
    xml.replace(
      '    <bpmn:exclusiveGateway id="reviewDecision"',
      `
    <bpmn:boundaryEvent id="deadline" attachedToRef="reviewOrder">
      <bpmn:timerEventDefinition>
        <bpmn:timeDuration xsi:type="bpmn:tFormalExpression">"PT1H"</bpmn:timeDuration>
      </bpmn:timerEventDefinition>
    </bpmn:boundaryEvent>
    <bpmn:exclusiveGateway id="reviewDecision"`,
    ),
    "unsupported-timer-multi-instance",
    "deadline",
  );
  assertInvalid(
    xml
      .replace(
        'id="revisedAmount" name="amount" itemSubjectRef="OrderAmount"',
        'id="revisedAmount" name="votes" itemSubjectRef="ReviewVotes"',
      )
      .replace(
        "<bpmn:sourceRef>revisedAmount</bpmn:sourceRef><bpmn:targetRef>amount</bpmn:targetRef>",
        "<bpmn:sourceRef>revisedAmount</bpmn:sourceRef><bpmn:targetRef>reviewVotes</bpmn:targetRef>",
      ),
    "shared-multi-instance-output",
    "reviseOrder",
  );
  assertInvalid(
    xml.replace(
      '<bpmn:sequenceFlow id="initialSubmission" sourceRef="submitted" targetRef="reviewEntry" />',
      `<bpmn:exclusiveGateway id="precheck" default="startReview" />
      <bpmn:endEvent id="prematureEnd" />
      ${flow("initialSubmission", "submitted", "precheck")}
      ${flow("startReview", "precheck", "reviewEntry")}
      ${flow("quitBeforeReview", "precheck", "prematureEnd", "all(reviewVotes)")}`,
    ),
    "premature-multi-instance-output-read",
    "precheck",
  );
  const reviser =
    /<bpmn:userTask id="reviseOrder"[\s\S]*?<\/bpmn:userTask>/u.exec(xml)?.[0];
  assert.ok(reviser);
  const writer = reviser
    .replaceAll("reviseOrder", "otherWriter")
    .replaceAll("previousAmount", "otherInput")
    .replaceAll("revisedAmount", "otherOutput");
  assertInvalid(
    xml.replace(
      '<bpmn:sequenceFlow id="initialSubmission" sourceRef="submitted" targetRef="reviewEntry" />',
      `${gateway("splitBeforeReview", "parallel")}
      ${writer}
      <bpmn:endEvent id="otherEnd" />
      ${flow("initialSubmission", "submitted", "splitBeforeReview")}
      ${flow("startReview", "splitBeforeReview", "reviewEntry")}
      ${flow("startOther", "splitBeforeReview", "otherWriter")}
      ${flow("endOther", "otherWriter", "otherEnd")}`,
    ),
    "concurrent-multi-instance-input-write",
    "otherWriter",
  );
});

test("accepts a fixed Potential Owner in both modes and diagnoses role combinations", () => {
  const xml = readFileSync(
    new URL(
      "../../apps/server/examples/order-approval-with-sequential-reviews.bpmn",
      import.meta.url,
    ),
    "utf8",
  );
  for (const sequential of [true, false]) {
    const result = importBpmn(
      xml.replace('isSequential="true"', `isSequential="${sequential}"`),
    );
    assert.equal(result.status, "valid", JSON.stringify(result.diagnostics));
    const task = result.model.nodes.find(({ id }) => id === "reviewPosition");
    assert.equal(task?.kind, "userTask");
    assert.equal(task.multiInstance?.resourceId, "purchasing-reviewer");
    assert.ok(
      result.model.requiredCapabilities.includes("multi-instance-fixed-role"),
    );
    assert.ok(
      result.model.requiredCapabilities.includes(
        sequential ? "sequential-multi-instance" : "parallel-multi-instance",
      ),
    );
  }
  const directOwner =
    /<bpmn:potentialOwner>\s*<bpmn:resourceRef>purchasing-reviewer<\/bpmn:resourceRef>\s*<\/bpmn:potentialOwner>/u;
  for (const replacement of [
    "",
    "$&$&",
    "<bpmn:potentialOwner><bpmn:resourceRef>unknown</bpmn:resourceRef></bpmn:potentialOwner>",
    '<bpmn:potentialOwner><bpmn:resourceRef>purchasing-reviewer</bpmn:resourceRef><bpmn:resourceParameterBinding parameterRef="role" /></bpmn:potentialOwner>',
  ])
    assertInvalid(
      xml.replace(directOwner, replacement),
      "invalid-multi-instance-role",
    );

  assertInvalid(
    xml.replace('behavior="All"', 'behavior="One"'),
    "unsupported-multi-instance",
  );
});

test("types a Multi-Instance Completion Condition against the named Boolean output item", () => {
  const xml = readFileSync(
    new URL(
      "../../apps/server/examples/order-approval-with-parallel-reviews.bpmn",
      import.meta.url,
    ),
    "utf8",
  );
  function condition(source: string) {
    return xml.replace(
      "</bpmn:multiInstanceLoopCharacteristics>",
      '<bpmn:completionCondition xsi:type="bpmn:tFormalExpression">' +
        source +
        "</bpmn:completionCondition></bpmn:multiInstanceLoopCharacteristics>",
    );
  }
  const result = importBpmn(condition("reviewVote = false"));
  assert.equal(result.status, "valid", JSON.stringify(result.diagnostics));
  const task = result.model.nodes.find(({ id }) => id === "reviewOrder");
  assert.equal(task?.kind, "userTask");
  assert.deepEqual(task.multiInstance?.completionCondition, {
    source: "reviewVote = false",
    language: EXPRESSION_LANGUAGE,
  });
  assert.ok(
    result.model.requiredCapabilities.includes(
      "multi-instance-completion-condition",
    ),
  );

  for (const source of ["reviewVotes", "reviewKind", "12", "all(reviewVote)"])
    assertInvalid(condition(source), "invalid-expression", "reviewOrder");
  assertInvalid(
    condition("true").replace(' name="reviewVote"', ""),
    "invalid-multi-instance",
    "reviewOrder",
  );
  assertInvalid(
    condition("reviewVote").replace(
      'id="localReviewVote" name="reviewVote" itemSubjectRef="ReviewVote"',
      'id="localReviewVote" name="reviewVote" itemSubjectRef="ReviewKind"',
    ),
    "invalid-multi-instance",
    "localReviewVote",
  );
});

test("imports an interrupting duration timer with its real attachment and outgoing flow", () => {
  for (const [literal, durationMs] of [
    [timerLiteral, 129_600_001],
    ['"PT48H"', 172_800_000],
    ['"PT0.5S"', 500],
    ['"PT0.001S"', 1],
    ['"P3652058DT23H59M59.999S"', 315_537_897_599_999],
  ] as const) {
    const xml = timerFixture.replace(timerLiteral, literal);
    const imported = importBpmn(xml);
    assert.equal(
      imported.status,
      "valid",
      JSON.stringify(imported.diagnostics),
    );
    assert.deepEqual(
      imported.model.nodes.find(({ id }) => id === "deadline"),
      {
        id: "deadline",
        kind: "boundaryTimer",
        attachedTo: "review",
        durationMs,
        duration: { source: literal, language: EXPRESSION_LANGUAGE },
      },
    );
    assert.deepEqual(imported.model.requiredCapabilities, [
      "boundary-timer",
      "expressions",
      "sequence",
      "user-task",
    ]);
    assert.equal(imported.model.originalXml, xml);
    assert.equal(
      imported.model.flows.filter(({ target }) => target === "deadline").length,
      0,
    );
  }
  assertInvalid(
    timerFixture.replace(`language="${EXPRESSION_LANGUAGE}"`, ""),
    "unsupported-expression-language",
    "deadline",
  );
  assertInvalid(
    timerFixture.replace(EXPRESSION_LANGUAGE, "urn:unknown"),
    "unsupported-expression-language",
    "deadline",
  );
  const inheritedLanguage = timerFixture
    .replace(
      "<bpmn:definitions ",
      `<bpmn:definitions expressionLanguage="${EXPRESSION_LANGUAGE}" `,
    )
    .replace(`language="${EXPRESSION_LANGUAGE}"`, "");
  assert.equal(importBpmn(inheritedLanguage).status, "valid");
  const missingCapability = importBpmn(timerFixture, {
    availableCapabilities: new Set(["expressions", "sequence", "user-task"]),
  });
  assert.equal(missingCapability.status, "invalid");
  assert.match(
    missingCapability.diagnostics[0]?.message ?? "",
    /boundary-timer/,
  );
});

test("diagnoses unsupported boundary events and durations at the event", () => {
  for (const duration of [
    "PT0S",
    "P",
    "PT",
    "P1DT",
    "-PT2H",
    "P1Y",
    "P1M",
    "P1W",
    "PT0.0001S",
    "PT.5S",
    "P3652059D",
    "PT999999999999999H",
  ]) {
    assertInvalid(
      timerFixture.replace(timerLiteral, `"${duration}"`),
      "invalid-timer-duration",
      "deadline",
    );
  }
  assertInvalid(
    timerFixture.replace(timerLiteral, `(${timerLiteral})`),
    "invalid-timer-duration",
    "deadline",
  );
  assertInvalid(
    timerFixture.replaceAll("timeDuration", "timeCycle"),
    "invalid-timer-duration",
    "deadline",
  );
  assertInvalid(
    timerFixture.replaceAll("timeDuration", "timeDate"),
    "invalid-timer-duration",
    "deadline",
  );
  assertInvalid(
    timerFixture.replace(
      'attachedToRef="review"',
      'attachedToRef="review" cancelActivity="invalid"',
    ),
    "unsupported-boundary-timer",
    "deadline",
  );
  assertInvalid(
    timerFixture.replace('attachedToRef="review"', 'attachedToRef="start"'),
    "invalid-timer-attachment",
    "deadline",
  );
  assertInvalid(
    timerFixture.replace('targetRef="done"', 'targetRef="deadline"'),
    "invalid-timer-degree",
    "deadline",
  );
  assertInvalid(
    timerFixture.replace('sourceRef="deadline"', 'sourceRef="review"'),
    "invalid-timer-degree",
    "deadline",
  );
  const extraTimer = timerFixture.match(
    /<bpmn:boundaryEvent[\s\S]+?<\/bpmn:boundaryEvent>/u,
  )?.[0];
  assert.ok(extraTimer);
  assertInvalid(
    timerFixture.replace(
      extraTimer,
      `${extraTimer}${extraTimer.replace('id="deadline"', 'id="otherDeadline"')}`,
    ),
    "duplicate-boundary-timer",
    "otherDeadline",
  );
  const loop = `<bpmn:standardLoopCharacteristics><bpmn:loopCondition language="${EXPRESSION_LANGUAGE}">false</bpmn:loopCondition></bpmn:standardLoopCharacteristics>`;
  assertInvalid(
    timerFixture.replace("</bpmn:userTask>", `${loop}</bpmn:userTask>`),
    "unsupported-timer-activity-loop",
    "deadline",
  );
});

test("requires a timed AND branch to synchronize through the same enclosing join", () => {
  const split = gateway("fork", "parallel");
  const merge = gateway("merge", "exclusive");
  const join = gateway("join", "parallel");
  const body = timerFixture
    .replace('<bpmn:endEvent id="expired" />', split + merge + join)
    .replace(
      'sourceRef="start" targetRef="review"',
      'sourceRef="start" targetRef="fork"',
    )
    .replace('targetRef="done"', 'targetRef="merge"')
    .replace('targetRef="expired"', 'targetRef="merge"')
    .replace(
      "</bpmn:process>",
      flow("toReview", "fork", "review") +
        flow("other", "fork", "join") +
        flow("mergeToJoin", "merge", "join") +
        flow("finish", "join", "done") +
        "</bpmn:process>",
    );
  assert.equal(
    importBpmn(body).status,
    "valid",
    JSON.stringify(importBpmn(body).diagnostics),
  );
  const crossing = body
    .replace(merge, '<bpmn:endEvent id="expired" />')
    .replace(
      'id="normal" sourceRef="review" targetRef="merge"',
      'id="normal" sourceRef="review" targetRef="join"',
    )
    .replace(
      'id="timeout" sourceRef="deadline" targetRef="merge"',
      'id="timeout" sourceRef="deadline" targetRef="expired"',
    )
    .replace(flow("mergeToJoin", "merge", "join"), "");
  assertInvalid(crossing, "incomplete-parallel-join", "fork");
});

test("permits a timer and its merge inside a graph loop", () => {
  const loop = timerFixture
    .replace(
      "<bpmn:definitions ",
      `<bpmn:definitions expressionLanguage="${EXPRESSION_LANGUAGE}" `,
    )
    .replace(
      '<bpmn:endEvent id="expired" />',
      gateway("header", "exclusive") +
        gateway("merge", "exclusive") +
        '<bpmn:exclusiveGateway id="again" default="finish"/>',
    )
    .replace(
      'sourceRef="start" targetRef="review"',
      'sourceRef="start" targetRef="header"',
    )
    .replace('targetRef="done"', 'targetRef="merge"')
    .replace('targetRef="expired"', 'targetRef="merge"')
    .replace(
      "</bpmn:process>",
      flow("toReview", "header", "review") +
        flow("decide", "merge", "again") +
        flow("repeat", "again", "header", "true") +
        flow("finish", "again", "done") +
        "</bpmn:process>",
    );
  const result = importBpmn(loop);
  assert.equal(result.status, "valid", JSON.stringify(result.diagnostics));
  assert.ok(result.model.requiredCapabilities.includes("graph-loop"));
});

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
    "invalid-operation-reference",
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

test("imports a non-interrupting Boundary Timer and requires its capability", () => {
  const xml = readFileSync(
    new URL("./fixtures/non-interrupting-timer.bpmn", import.meta.url),
    "utf8",
  );
  for (const document of [
    xml,
    xml.replace('cancelActivity="false"', 'cancelActivity="0"'),
  ]) {
    const result = importBpmn(document);
    assert.equal(result.status, "valid", JSON.stringify(result));
    const reminder = result.model.nodes.find(({ id }) => id === "reminder");
    assert.equal(reminder?.kind, "boundaryTimer");
    assert.equal(reminder.interrupting, false);
    assert.equal(reminder.durationMs, 500);
    assert.ok(
      result.model.requiredCapabilities.includes(
        "non-interrupting-boundary-timer",
      ),
    );
  }
  const unavailable = importBpmn(xml, {
    availableCapabilities: new Set([
      "sequence",
      "user-task",
      "boundary-timer",
      "expressions",
    ]),
  });
  assert.equal(unavailable.status, "invalid");
  assert.ok(
    unavailable.diagnostics.some(({ message }) =>
      message.includes("non-interrupting-boundary-timer"),
    ),
  );
  assertInvalid(
    xml.replace('attachedToRef="review"', 'attachedToRef="done"'),
    "invalid-timer-attachment",
    "reminder",
  );
  assertInvalid(
    xml.replaceAll("timeDuration", "timeCycle"),
    "invalid-timer-duration",
    "reminder",
  );
});
