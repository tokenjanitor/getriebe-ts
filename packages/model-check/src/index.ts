import { type BpmnModel, bpmnNodes } from "@getriebe/bpmn";
import { expandCalls, type ResolveBehaviorCall } from "./calls.js";
import { type CheckStep, compile, maxReviewItems } from "./compile.js";
import {
  type BehaviorLimits,
  explore,
  isCompleted,
  type State,
} from "./explore.js";

export type { BehaviorCallTarget, ResolveBehaviorCall } from "./calls.js";
export type { CheckStep } from "./compile.js";
export type { BehaviorLimits } from "./explore.js";

export const checkerVersion = "marking-search/v8";
export const defaultBehaviorLimits: BehaviorLimits = Object.freeze({
  maxStates: 1_000,
  maxTransitions: 10_000,
  maxLiveTokens: 64,
});

const properties = [
  "deadlock-freedom",
  "option-to-complete",
  "clean-completion",
  "element-executability",
  "xor-route-coverage",
] as const;
export type BehaviorProperty = (typeof properties)[number];
export type BehaviorResult = "proven" | "violated" | "unknown" | "not_checked";

export interface Counterexample {
  readonly kind: "concrete" | "abstract";
  readonly steps: readonly CheckStep[];
  readonly elementId?: string;
  readonly scopeId?: string;
  readonly modelVersionId?: string;
  readonly scopeVersionId?: string;
}

export interface BehavioralCheck {
  readonly property: BehaviorProperty;
  readonly result: BehaviorResult;
  readonly message: string;
  readonly assumptions: readonly string[];
  readonly limits: BehaviorLimits;
  readonly counterexample?: Counterexample;
}

export interface BehaviorReport {
  readonly checkerVersion: string;
  readonly behavioralChecks: readonly BehavioralCheck[];
  readonly exploredStates: number;
  readonly exploredTransitions: number;
  readonly closed: boolean;
  readonly targetVersionIds?: readonly string[];
}

export interface BehaviorDiagnostic {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly elementId?: string;
  readonly scopeId?: string;
  readonly modelVersionId?: string;
  readonly scopeVersionId?: string;
}

const assumptions = Object.freeze([
  "The input is a structurally accepted Getriebe BPMN model.",
  "The model counts control-flow tokens including waiting tokens for timed tasks. It omits token IDs, concrete data, storage and execution capacity.",
  "Tasks can complete successfully and conditions can be evaluated. Technical errors, timing and fair scheduling are outside this check.",
  "Non-literal expressions and data-dependent loop exits are overapproximated. Each enabled control-flow action can be scheduled.",
  "An interrupting timer and task completion compete for one waiting token. Timer outcomes are abstract choices and the model has no clock.",
]);

interface Previous {
  readonly source: State;
  readonly step: CheckStep;
}

type Paths = ReadonlyMap<State, Previous | undefined>;

interface Witness {
  readonly state: State;
  readonly step?: CheckStep;
  readonly uncertain?: boolean;
}

function pathsFrom(initial: State, exact: boolean): Paths {
  const seen = new Map<State, Previous | undefined>([[initial, undefined]]);
  const queue = [initial];
  for (const source of queue) {
    for (const { action, target } of source.edges) {
      if (
        target === undefined ||
        seen.has(target) ||
        (exact && action.abstract)
      )
        continue;
      seen.set(target, { source, step: action.step });
      queue.push(target);
    }
  }
  return seen;
}

function trace(paths: Paths, state: State): CheckStep[] {
  const steps: CheckStep[] = [];
  for (
    let entry = paths.get(state);
    entry !== undefined;
    entry = paths.get(entry.source)
  )
    steps.push(entry.step);
  return steps.reverse();
}

function canFinish(
  states: readonly State[],
  exact: boolean,
): ReadonlySet<State> {
  const previous = new Map<State, State[]>();
  const queue = states.filter(isCompleted);
  const seen = new Set(queue);
  for (const source of states) {
    for (const { action, target } of source.edges) {
      if (target === undefined || (exact && action.abstract)) continue;
      const inputs = previous.get(target);
      if (inputs === undefined) previous.set(target, [source]);
      else inputs.push(source);
    }
  }
  for (const state of queue) {
    for (const source of previous.get(state) ?? []) {
      if (seen.has(source)) continue;
      seen.add(source);
      queue.push(source);
    }
  }
  return seen;
}

function validateLimits(options: Partial<BehaviorLimits>): BehaviorLimits {
  const limits = Object.freeze({ ...defaultBehaviorLimits, ...options });
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < (key === "maxStates" ? 0 : 1)) {
      throw new RangeError(`Invalid behavior check limit ${key}`);
    }
  }
  return limits;
}

export function checkModelBehavior(
  model: BpmnModel,
  options: Partial<BehaviorLimits> = {},
  resolveCall?: ResolveBehaviorCall,
): BehaviorReport {
  const limits = validateLimits(options);
  const calls = expandCalls(model, resolveCall);
  const nodes = [...bpmnNodes(calls.model)];
  const usesMultiInstance = nodes.some(
    (node) => node.kind === "userTask" && node.multiInstance !== undefined,
  );
  const modelAssumptions = [...assumptions];
  if (calls.targetVersionIds.length > 0)
    modelAssumptions.push(
      "Call Activities keep a waiting token until their bound target scope finishes. The check abstracts data exchange and models withdrawal as scope interruption.",
    );
  if (nodes.some(({ kind }) => kind === "businessRuleTask"))
    modelAssumptions.push(
      "A Business Rule Task is one successful automatic transition. The checker does not evaluate decision rules or their concrete outputs.",
    );
  if (nodes.some(({ kind }) => kind === "scriptTask"))
    modelAssumptions.push(
      "A Script Task is one successful automatic transition. Evaluation, concrete results and runtime failures are outside this abstraction.",
    );
  if (
    nodes.some(
      ({ kind }) => kind === "intermediateTimer" || kind === "terminateEnd",
    )
  )
    modelAssumptions.push(
      "Intermediate waits allow a separate timer action. A Terminate End Event removes all control-flow tokens inside its own scope, including nested scopes.",
    );
  if (
    nodes.some(
      (node) => node.kind === "boundaryTimer" && node.interrupting === false,
    )
  )
    modelAssumptions.push(
      "A non-interrupting Boundary Timer offers one optional additional path per waiting task. The task can complete before or after that path starts. The check omits deadlines, escalation priority, replay and persistence.",
    );
  if (nodes.some(({ kind }) => kind === "messageStart"))
    modelAssumptions.push(
      "The check explores each Start Event as an alternative trigger. Message payloads and authorization are outside the control-flow abstraction.",
    );
  if (nodes.some(({ kind }) => kind === "sendTask" || kind === "messageCatch"))
    modelAssumptions.push(
      "A Send Task can obtain transport acceptance, and a Message Catch Event can receive a matching reply. The check omits dispatch and correlation state.",
    );
  if (nodes.some(({ kind }) => kind === "eventBasedGateway"))
    modelAssumptions.push(
      "The Event-Based Gateway offers both message and timer branches as alternative control-flow transitions. The checker omits time, buffering and transport arrival.",
    );
  if (usesMultiInstance)
    modelAssumptions.push(
      "The checker explores bounded list sizes and Boolean vote counts. A sequential round can take one member completion at a time. All members of a parallel round may complete in any order. The checker assumes the modeled roles can act.",
      "The checker preserves all(booleanList) outcomes at a directly following XOR. Other data-dependent conditions remain overapproximated. Vote order, task identity and recovery are outside this abstraction.",
      `Fixed roles allow any list size. The checker explores at most ${maxReviewItems} items and respects the state, transition and live-token limits. Omitted sizes leave the search open. An interrupting scope exit clears the waiting member and accumulated vote tokens.`,
    );
  function check(
    property: BehaviorProperty,
    result: BehaviorResult,
    message: string,
    counterexample?: Counterexample,
  ): BehavioralCheck {
    return {
      property,
      result,
      message,
      assumptions: modelAssumptions,
      limits,
      ...(counterexample === undefined ? {} : { counterexample }),
    };
  }
  const checkedTargets =
    calls.targetVersionIds.length === 0
      ? {}
      : { targetVersionIds: calls.targetVersionIds };
  const usesServiceFaults = nodes.some(
    (node) =>
      node.kind === "serviceTask" &&
      (node.operation?.errorCodes.length ?? 0) > 0,
  );
  const usesErrors =
    usesServiceFaults ||
    nodes.some(({ kind }) => kind === "errorEnd" || kind === "boundaryError");
  if (usesErrors)
    modelAssumptions.push(
      "A BPMN Error matches the nearest eligible Boundary Event with the exact code. A direct Service Task boundary takes precedence over enclosing bound Call Activities. The transition interrupts the selected activity or scope once. An unhandled Error is a modeled terminal outcome for the control-flow properties.",
    );
  if (usesServiceFaults)
    modelAssumptions.push(
      "A Service Task can succeed or report any declared operation fault from its waiting state. Faults are abstract alternatives. The check omits handler and connector behavior, data versions, attempt state, authorization, persistence and recovery.",
    );
  if (limits.maxStates === 0 || calls.unresolved) {
    return {
      checkerVersion,
      behavioralChecks: properties.map((property) =>
        check(
          property,
          "not_checked",
          calls.unresolved
            ? "The Call Activity chain requires bound target versions"
            : "Behavior check was disabled",
        ),
      ),
      exploredStates: 0,
      exploredTransitions: 0,
      closed: false,
      ...checkedTargets,
    };
  }
  const program = compile(calls.model, limits.maxLiveTokens);
  const search = explore(program, limits);
  const scopePlaces = [...program.scopePlaces].sort(
    ([, one], [, other]) => other.depth - one.depth,
  );
  const activeScope = (state: State) =>
    scopePlaces.find(([place]) => state.marking.count(place) > 0)?.[1];
  const all = pathsFrom(search.initial, false);
  const exact = pathsFrom(search.initial, true);
  const blocked = search.states.filter(
    (state) =>
      state.expanded && state.edges.length === 0 && !isCompleted(state),
  );
  const lostControl = search.states.filter(
    (state) => !state.ended && state.marking.size === 0,
  );
  const knownNodes = new Set<string>();
  const possibleNodes = new Set<string>();
  const routingErrors: Witness[] = [];

  function isConcrete(witness: Witness): boolean {
    return exact.has(witness.state) && witness.uncertain !== true;
  }

  function example(witness: Witness): Counterexample {
    const { state, step } = witness;
    const concrete = isConcrete(witness);
    const internalSteps = trace(concrete ? exact : all, state);
    if (step !== undefined) internalSteps.push(step);
    const steps = internalSteps.map(calls.publicStep);
    const last = internalSteps.at(-1);
    const blockedScope =
      step === undefined ? activeScope(state)?.scopeId : undefined;
    const elementId = blockedScope ?? last?.elementId;
    const scopeId = blockedScope ?? last?.scopeId;
    return {
      kind: concrete ? "concrete" : "abstract",
      steps,
      ...calls.location(elementId, scopeId),
    };
  }

  for (const state of search.states) {
    for (const { action } of state.edges) {
      if (action.step.outcome === "no-route")
        routingErrors.push({
          state,
          step: action.step,
          uncertain: action.abstract,
        });
      if (action.step.outcome === "skip") continue;
      possibleNodes.add(action.step.elementId);
      if (action.step.handlerElementId !== undefined)
        possibleNodes.add(action.step.handlerElementId);
      if (exact.has(state) && !action.abstract) {
        knownNodes.add(action.step.elementId);
        if (action.step.handlerElementId !== undefined)
          knownNodes.add(action.step.handlerElementId);
      }
    }
  }

  function universal(
    property: BehaviorProperty,
    witnesses: readonly Witness[],
    passes: string,
    fails: string,
  ): BehavioralCheck {
    const concrete = witnesses.find(isConcrete);
    if (concrete !== undefined)
      return check(property, "violated", fails, example(concrete));
    const possible = witnesses[0];
    if (possible !== undefined)
      return check(
        property,
        "unknown",
        `The abstraction permits a counterexample: ${fails}`,
        example(possible),
      );
    return search.closed
      ? check(property, "proven", passes)
      : check(
          property,
          "unknown",
          "Exploration did not close within the configured bounds",
        );
  }

  const deadlocks = blocked.map((state) => ({ state }));
  const optionFrom = search.closed
    ? canFinish(search.states, false)
    : undefined;
  const exactOptionFrom = search.closed
    ? canFinish(search.states, true)
    : undefined;
  const noCompletion =
    optionFrom === undefined
      ? deadlocks
      : search.states
          .filter((state) => !optionFrom.has(state))
          .sort(
            (one, other) =>
              (activeScope(other)?.depth ?? 0) - (activeScope(one)?.depth ?? 0),
          )
          .map((state) => ({ state }));
  let completion = universal(
    "option-to-complete",
    [...noCompletion, ...routingErrors],
    "Completion is possible from every reachable state",
    "A reachable state has no continuation to completion",
  );
  if (
    completion.result === "proven" &&
    exactOptionFrom?.size !== search.states.length
  ) {
    completion = check(
      "option-to-complete",
      "unknown",
      "Some completion paths require abstract choices",
    );
  }
  // A locally declared catch may be intentionally unused by this version
  // of its target process. Deployment permits an unmatched code in either file.
  const mandatoryNodes = nodes.filter(({ kind }) => kind !== "boundaryError");
  const unreachable = search.closed
    ? mandatoryNodes.find(({ id }) => !possibleNodes.has(id))
    : undefined;
  const missingExample = mandatoryNodes.find(({ id }) => !knownNodes.has(id));
  const unreachableScopeId =
    unreachable === undefined
      ? undefined
      : program.nodeScopes.get(unreachable.id);
  const executable =
    unreachable !== undefined && usesErrors
      ? check(
          "element-executability",
          "unknown",
          `Element ${calls.location(unreachable.id).elementId} has no execution witness under the bound Error routes`,
        )
      : unreachable !== undefined
        ? check(
            "element-executability",
            "violated",
            "An executable element is unreachable in the closed control-flow graph",
            {
              kind: "concrete",
              steps: [],
              ...calls.location(unreachable.id, unreachableScopeId),
            },
          )
        : missingExample !== undefined
          ? check(
              "element-executability",
              "unknown",
              `Element ${calls.location(missingExample.id).elementId} lacks a concrete execution witness`,
            )
          : check(
              "element-executability",
              "proven",
              "Every executable element has a concrete execution witness",
            );

  return {
    checkerVersion,
    behavioralChecks: [
      universal(
        "deadlock-freedom",
        deadlocks,
        "No reachable non-completed marking is stuck",
        "A reachable non-completed marking has no enabled action",
      ),
      completion,
      universal(
        "clean-completion",
        lostControl.map((state) => ({ state })),
        "Every reachable empty marking follows an End Event",
        "All control-flow tokens disappear without an End Event",
      ),
      executable,
      universal(
        "xor-route-coverage",
        routingErrors,
        "Every reachable XOR decision has a route after successful condition evaluation",
        "A reachable XOR decision has no selected route and no default",
      ),
    ],
    exploredStates: search.states.length,
    exploredTransitions: search.transitions,
    closed: search.closed,
    ...checkedTargets,
  };
}

export function deploymentDecision(
  structure: "valid" | "invalid" | "unknown",
  report?: BehaviorReport,
): {
  readonly deployable: boolean;
  readonly diagnostics: readonly BehaviorDiagnostic[];
} {
  if (structure !== "valid") {
    return {
      deployable: false,
      diagnostics: [
        {
          severity: "error",
          code: `structure-${structure}`,
          message: "Deployment requires confirmed supported structure",
        },
      ],
    };
  }
  const diagnostics: BehaviorDiagnostic[] = [];
  if (report === undefined)
    diagnostics.push({
      severity: "warning",
      code: "behavior-not-checked",
      message: "Behavior was not checked",
    });
  for (const check of report?.behavioralChecks ?? []) {
    if (check.result === "proven") continue;
    const elementId = check.counterexample?.elementId;
    const scopeId = check.counterexample?.scopeId;
    const modelVersionId = check.counterexample?.modelVersionId;
    const scopeVersionId = check.counterexample?.scopeVersionId;
    diagnostics.push({
      severity:
        check.result === "violated" && check.counterexample?.kind === "concrete"
          ? "error"
          : "warning",
      code: `behavior-${check.property}-${check.result}`,
      message: check.message,
      ...(elementId === undefined ? {} : { elementId }),
      ...(scopeId === undefined ? {} : { scopeId }),
      ...(modelVersionId === undefined ? {} : { modelVersionId }),
      ...(scopeVersionId === undefined ? {} : { scopeVersionId }),
    });
  }
  return {
    deployable: !diagnostics.some(({ severity }) => severity === "error"),
    diagnostics,
  };
}
