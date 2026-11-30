import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BPMN_NAMESPACE, type BpmnModel, importBpmn } from "@getriebe/bpmn";
import {
  type BehaviorProperty,
  type BehaviorReport,
  checkModelBehavior,
  deploymentDecision,
} from "@getriebe/model-check";
import { test } from "vitest";
import { compile } from "../src/compile.js";
import { explore } from "../src/explore.js";

const language =
  "https://tokenjanitor.github.io/getriebe/languages/expression/v1";
const start = '<bpmn:startEvent id="start"/>';
const end = '<bpmn:endEvent id="end"/>';
const secondEnd = '<bpmn:endEvent id="second"/>';

function model(body: string, roots = ""): BpmnModel {
  const result =
    importBpmn(`<bpmn:definitions xmlns:bpmn="${BPMN_NAMESPACE}" xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:test" expressionLanguage="${language}">
  ${roots}
  <bpmn:process isExecutable="true" id="Test">${body}</bpmn:process>
  </bpmn:definitions>`);
  assert.equal(result.status, "valid", JSON.stringify(result.diagnostics));
  return result.model;
}

function flow(
  id: string,
  source: string,
  target: string,
  condition?: string,
): string {
  const expression =
    condition === undefined
      ? ""
      : `<bpmn:conditionExpression>${condition}</bpmn:conditionExpression>`;
  return `<bpmn:sequenceFlow id="${id}" sourceRef="${source}" targetRef="${target}">${expression}</bpmn:sequenceFlow>`;
}

function sequence(): BpmnModel {
  return model(start + end + flow("fromStart", "start", "end"));
}

function finding(report: BehaviorReport, property: BehaviorProperty) {
  const found = report.behavioralChecks.find(
    (check) => check.property === property,
  );
  assert.ok(found);
  return found;
}

function exclusive(first: string, next: string, typed = false): BpmnModel {
  return model(
    start +
      '<bpmn:exclusiveGateway id="choose"/>' +
      end +
      secondEnd +
      (typed ? '<bpmn:property id="approved" itemSubjectRef="Flag"/>' : "") +
      flow("route", "start", "choose") +
      flow("primary", "choose", "end", first) +
      flow("secondary", "choose", "second", next),
    typed ? '<bpmn:itemDefinition id="Flag" structureRef="xs:boolean"/>' : "",
  );
}

test("explores full vote counts for every round size and correlates the immediate all guard", () => {
  const xml = readFileSync(
    new URL(
      "../../../apps/server/examples/order-approval-with-parallel-reviews.bpmn",
      import.meta.url,
    ),
    "utf8",
  );
  const result = importBpmn(xml);
  assert.equal(result.status, "valid", JSON.stringify(result.diagnostics));
  const graph = explore(compile(result.model, 64), {
    maxStates: 100,
    maxTransitions: 1_000,
    maxLiveTokens: 64,
  });
  assert.equal(graph.closed, true);
  const explored = graph.states.flatMap(({ edges }) => edges);
  const opened = explored.filter(
    ({ action }) => action.step.outcome === "round-opened",
  );
  assert.deepEqual(
    opened.map(({ action }) => action.step.reviewCount),
    [1, 2, 3],
  );
  const publications = new Set<string>();
  for (const { action, target } of explored) {
    if (action.step.outcome !== "round-published") continue;
    const { reviewCount, approvals } = action.step;
    publications.add(`${reviewCount}/${approvals}`);
    assert.ok(target);
    assert.deepEqual(
      target.edges.map(({ action }) => action.step.flowId),
      [reviewCount === approvals ? "allApproved" : "requiresRevision"],
    );
  }
  assert.deepEqual([...publications].sort(), [
    "1/0",
    "1/1",
    "2/0",
    "2/1",
    "2/2",
    "3/0",
    "3/1",
    "3/2",
    "3/3",
  ]);
  for (const limits of [{ maxStates: 3 }, { maxLiveTokens: 2 }]) {
    const report = checkModelBehavior(result.model, limits);
    assert.equal(report.closed, false);
    assert.ok(
      report.behavioralChecks.some(({ result }) => result === "unknown"),
    );
  }
});

test("closed finite sequence and independent parallel ends establish their control-flow properties", () => {
  const fork = model(
    start +
      '<bpmn:parallelGateway id="fork"/>' +
      end +
      secondEnd +
      flow("beginFork", "start", "fork") +
      flow("firstBranch", "fork", "end") +
      flow("secondBranch", "fork", "second"),
  );
  for (const input of [sequence(), fork]) {
    const report = checkModelBehavior(input);
    assert.equal(report.closed, true);
    assert.ok(
      report.behavioralChecks.every((check) => check.result === "proven"),
    );
    assert.deepEqual(deploymentDecision("valid", report), {
      deployable: true,
      diagnostics: [],
    });
  }
});

test("a sequential review opens one position at a time and loses all round tokens on scope interruption", () => {
  const xml = readFileSync(
    new URL(
      "../../../apps/server/test/fixtures/sequential-review-deadline.bpmn",
      import.meta.url,
    ),
    "utf8",
  );
  const imported = importBpmn(xml);
  assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
  const limits = { maxStates: 200, maxTransitions: 1_000, maxLiveTokens: 4 };
  const program = compile(imported.model, limits.maxLiveTokens);
  const search = explore(program, limits);
  const waitingPlaces = program.places.filter((place) =>
    /^review:reviewPosition:\d+:waiting(?::\d+)?$/u.test(place),
  );
  const reviewPlaces = program.places.filter((place) =>
    place.startsWith("review:reviewPosition:"),
  );
  assert.ok(waitingPlaces.length > 3);
  for (const state of search.states) {
    const countWaiting = waitingPlaces.reduce(
      (sum, place) => sum + state.marking.count(place),
      0,
    );
    assert.ok(countWaiting <= 1);
    for (const { action, target } of state.edges) {
      if (action.step.outcome === "round-opened" && target !== undefined) {
        assert.equal(
          waitingPlaces.reduce(
            (sum, place) => sum + target.marking.count(place),
            0,
          ),
          1,
        );
      }
      if (action.step.outcome === "round-published")
        assert.equal(countWaiting, 0);
    }
  }
  const touched = search.states.find(
    (state) =>
      state.marking.count("review:reviewPosition:3:waiting:1") === 1 &&
      state.marking.count("review:reviewPosition:3:reject") === 1,
  );
  assert.ok(touched);
  const deadline = touched.edges.find(
    ({ action }) => action.step.elementId === "reviewDeadline",
  );
  assert.ok(deadline?.target);
  assert.ok(
    reviewPlaces.every((place) => deadline.target?.marking.count(place) === 0),
  );
  assert.equal(search.closed, false);
  const report = checkModelBehavior(imported.model, limits);
  assert.equal(report.closed, false);
  assert.ok(report.behavioralChecks.some(({ result }) => result === "unknown"));
});

test("valid structure with a literal XOR failure exposes a concrete trace and blocks deployment", () => {
  const report = checkModelBehavior(exclusive("false", "false"));
  const routing = finding(report, "xor-route-coverage");
  assert.equal(routing.result, "violated");
  assert.deepEqual(routing.counterexample, {
    kind: "concrete",
    elementId: "choose",
    steps: [
      { elementId: "start" },
      { elementId: "choose", outcome: "no-route" },
    ],
  });
  assert.equal(finding(report, "option-to-complete").result, "violated");
  const deployment = deploymentDecision("valid", report);
  assert.equal(deployment.deployable, false);
  assert.ok(
    deployment.diagnostics.some(
      (issue) => issue.severity === "error" && issue.elementId === "choose",
    ),
  );
});

test("dynamic branches retain a potential no-route trace without claiming a concrete violation", () => {
  const report = checkModelBehavior(
    exclusive("approved", "approved = false", true),
  );
  const routing = finding(report, "xor-route-coverage");
  assert.equal(routing.result, "unknown");
  assert.equal(routing.counterexample?.kind, "abstract");
  assert.equal(routing.counterexample?.elementId, "choose");
  assert.equal(finding(report, "option-to-complete").result, "unknown");
  assert.equal(finding(report, "element-executability").result, "unknown");
  const deployment = deploymentDecision("valid", report);
  assert.equal(deployment.deployable, true);
  assert.ok(
    deployment.diagnostics.length > 0 &&
      deployment.diagnostics.every((issue) => issue.severity === "warning"),
  );
});

test("completion and an abstract timer compete for one waiting token", () => {
  const timedTask = `<bpmn:userTask id="review"><bpmn:potentialOwner><bpmn:resourceRef>reviewers</bpmn:resourceRef></bpmn:potentialOwner></bpmn:userTask>
    <bpmn:boundaryEvent id="deadline" attachedToRef="review"><bpmn:timerEventDefinition><bpmn:timeDuration>"PT0.5S"</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>`;
  const common =
    start +
    timedTask +
    end +
    secondEnd +
    flow("begin", "start", "review") +
    flow("normal", "review", "end");
  const root = '<bpmn:resource id="reviewers"/>';
  const accepted = model(common + flow("timeout", "deadline", "second"), root);
  const result = checkModelBehavior(accepted, { maxLiveTokens: 1 });
  assert.equal(result.closed, true);
  assert.equal(finding(result, "deadlock-freedom").result, "proven");
  assert.equal(finding(result, "clean-completion").result, "proven");
  assert.equal(finding(result, "element-executability").result, "unknown");

  const uncertain = model(
    '<bpmn:property id="approved" itemSubjectRef="Flag"/>' +
      common +
      '<bpmn:exclusiveGateway id="choose"/>' +
      '<bpmn:endEvent id="third"/>' +
      flow("timeout", "deadline", "choose") +
      flow("first", "choose", "second", "approved") +
      flow("secondChoice", "choose", "third", "approved = false"),
    `${root}<bpmn:itemDefinition id="Flag" structureRef="xs:boolean"/>`,
  );
  const report = checkModelBehavior(uncertain);
  const routing = finding(report, "xor-route-coverage");
  assert.equal(routing.result, "unknown");
  assert.equal(routing.counterexample?.kind, "abstract");
  assert.ok(
    routing.counterexample?.steps.some(
      ({ elementId, flowId }) =>
        elementId === "deadline" && flowId === "timeout",
    ),
  );
  const decision = deploymentDecision("valid", report);
  assert.equal(decision.deployable, true);
  assert.ok(
    decision.diagnostics.every(({ severity }) => severity === "warning"),
  );
});

test("an always-true unbounded task loop is not structurally deadlocked but cannot complete", () => {
  const input = model(
    start +
      `<bpmn:userTask id="review">
      <bpmn:potentialOwner><bpmn:resourceRef>reviewers</bpmn:resourceRef></bpmn:potentialOwner>
      <bpmn:standardLoopCharacteristics testBefore="false"><bpmn:loopCondition>true</bpmn:loopCondition></bpmn:standardLoopCharacteristics>
      </bpmn:userTask>` +
      end +
      flow("startReview", "start", "review") +
      flow("finish", "review", "end"),
    '<bpmn:resource id="reviewers"/>',
  );
  const report = checkModelBehavior(input);
  assert.equal(finding(report, "deadlock-freedom").result, "proven");
  assert.equal(finding(report, "option-to-complete").result, "violated");
  assert.equal(
    finding(report, "element-executability").counterexample?.elementId,
    "end",
  );
});

test("bounded and skipped checks warn, but unknown or unsupported structure blocks", () => {
  const limited = checkModelBehavior(sequence(), { maxStates: 1 });
  assert.equal(limited.closed, false);
  assert.equal(limited.exploredStates, 1);
  assert.equal(finding(limited, "deadlock-freedom").result, "unknown");
  assert.equal(deploymentDecision("valid", limited).deployable, true);
  const omitted = checkModelBehavior(sequence(), { maxStates: 0 });
  assert.ok(
    omitted.behavioralChecks.every((check) => check.result === "not_checked"),
  );
  assert.ok(
    deploymentDecision("valid", omitted).diagnostics.every(
      (diagnostic) => diagnostic.severity === "warning",
    ),
  );
  assert.equal(deploymentDecision("valid", omitted).deployable, true);
  assert.equal(deploymentDecision("unknown", limited).deployable, false);
  assert.equal(deploymentDecision("invalid").deployable, false);
});

test("preserves an established XOR violation when another path exhausts the search budget", () => {
  const input = model(
    start +
      '<bpmn:parallelGateway id="fork"/><bpmn:exclusiveGateway id="choose"/>' +
      end +
      secondEnd +
      '<bpmn:endEvent id="sibling"/>' +
      flow("beginFork", "start", "fork") +
      flow("firstBranch", "fork", "choose") +
      flow("siblingBranch", "fork", "sibling") +
      flow("primary", "choose", "end", "false") +
      flow("secondary", "choose", "second", "false"),
  );
  const report = checkModelBehavior(input, { maxTransitions: 3 });
  assert.equal(report.closed, false);
  assert.equal(finding(report, "xor-route-coverage").result, "violated");
  assert.equal(finding(report, "deadlock-freedom").result, "unknown");
  assert.equal(deploymentDecision("valid", report).deployable, false);
});

test("a later true guard never takes priority over an earlier true guard", () => {
  const report = checkModelBehavior(exclusive("true", "true"));
  assert.equal(finding(report, "xor-route-coverage").result, "proven");
  const execution = finding(report, "element-executability");
  assert.equal(execution.result, "violated");
  assert.equal(execution.counterexample?.elementId, "second");
});

test("a reminder preserves the normal path and an inner Terminate End withdraws its side path", () => {
  const timer =
    '<bpmn:boundaryEvent id="reminder" attachedToRef="confirm" cancelActivity="false"><bpmn:timerEventDefinition><bpmn:timeDuration>"PT1S"</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>';
  const user =
    '<bpmn:userTask id="confirm"><bpmn:potentialOwner><bpmn:resourceRef>reviewer</bpmn:resourceRef></bpmn:potentialOwner></bpmn:userTask>';
  const inner =
    '<bpmn:startEvent id="innerStart"/>' +
    user +
    timer +
    '<bpmn:endEvent id="confirmed"><bpmn:terminateEventDefinition/></bpmn:endEvent>' +
    '<bpmn:userTask id="send"><bpmn:potentialOwner><bpmn:resourceRef>reviewer</bpmn:resourceRef></bpmn:potentialOwner></bpmn:userTask>' +
    '<bpmn:endEvent id="reminded"/>' +
    flow("open", "innerStart", "confirm") +
    flow("normal", "confirm", "confirmed") +
    flow("side", "reminder", "send") +
    flow("sent", "send", "reminded");
  const roots = '<bpmn:resource id="reviewer" name="Reviewer"/>';
  const example = model(
    start +
      '<bpmn:subProcess id="scope">' +
      inner +
      "</bpmn:subProcess>" +
      end +
      flow("enter", "start", "scope") +
      flow("finish", "scope", "end"),
    roots,
  );
  const limits = { maxStates: 100, maxTransitions: 500, maxLiveTokens: 64 };
  const checked = checkModelBehavior(example, limits);
  assert.equal(checked.closed, true);
  assert.ok(
    checked.behavioralChecks[0]?.assumptions.some((value) =>
      value.includes("one optional additional path"),
    ),
  );
  const graph = explore(compile(example, 64), limits);
  const follow = (state: typeof graph.initial, elementId: string) => {
    const edge = state.edges.find(
      ({ action }) => action.step.elementId === elementId,
    );
    assert.ok(edge?.target, elementId);
    return edge.target;
  };
  const waiting = follow(
    follow(follow(follow(graph.initial, "start"), "scope"), "innerStart"),
    "confirm",
  );
  const reminded = follow(waiting, "reminder");
  assert.deepEqual(
    reminded.edges.map(({ action }) => action.step.elementId).sort(),
    ["confirm", "send"],
  );
  const stopping = follow(reminded, "confirm");
  const stopped = follow(stopping, "confirmed");
  assert.deepEqual(
    stopped.edges.map(({ action }) => action.step.elementId),
    ["end"],
  );

  const regularInner = inner.replace("<bpmn:terminateEventDefinition/>", "");
  const regularExample = model(
    start +
      '<bpmn:subProcess id="scope">' +
      regularInner +
      "</bpmn:subProcess>" +
      end +
      flow("enter", "start", "scope") +
      flow("finish", "scope", "end"),
    roots,
  );
  const regular = explore(compile(regularExample, 64), limits);
  const regularWaiting = follow(
    follow(follow(follow(regular.initial, "start"), "scope"), "innerStart"),
    "confirm",
  );
  const partial = follow(
    follow(follow(regularWaiting, "reminder"), "confirm"),
    "confirmed",
  );
  assert.deepEqual(
    partial.edges.map(({ action }) => action.step.elementId),
    ["send"],
  );
  assert.equal(
    follow(follow(follow(partial, "send"), "reminded"), "scope").edges[0]
      ?.action.step.elementId,
    "end",
  );
});
