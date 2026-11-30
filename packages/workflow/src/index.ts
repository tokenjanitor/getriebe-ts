import {
  type CompiledExpression,
  matchesInterval,
  type ScriptEvaluator,
} from "@getriebe/expressions";
import {
  type Marking,
  PetriNet,
  type PlaceTokens,
  type TokenId,
} from "@getriebe/petri";
import {
  bindMessagePayload,
  decodeMessagePayload,
  decodeProcessData,
  decodeProcessValue,
  type EncodedProcessValue,
  encodeProcessValue,
  MAX_UTC_TIMESTAMP_MS,
  type MessageType,
  MIN_UTC_TIMESTAMP_MS,
  messageTypeKey,
  type ProcessData,
  ValueError,
  type ValueKind,
} from "@getriebe/process-values";
import {
  compileDefinition,
  initialPlace,
  type ScopePlan,
  type WorkflowActivityKind,
  type WorkflowDefinition,
} from "./definition.js";
import {
  type MultiInstanceRound,
  restoreRound,
  roundRole,
  validateRoundItems,
} from "./multi-instance.js";

export {
  EXPRESSION_SCRIPT_FORMAT,
  JAVASCRIPT_SCRIPT_FORMAT,
  type ScriptEvaluator,
} from "@getriebe/expressions";
export { splitCalledElementId } from "./call.js";
export type {
  ActivityLoop,
  MultiInstance,
  MultiInstanceCompletionCondition,
  ParallelMultiInstance,
  SequenceFlow,
  WorkflowActivityKind,
  WorkflowCallActivity,
  WorkflowCallBinding,
  WorkflowDecisionTable,
  WorkflowDefinition,
  WorkflowDefinitionErrorCode,
  WorkflowExpression,
  WorkflowNode,
  WorkflowScope,
  WorkflowScriptTask,
} from "./definition.js";
export { WorkflowDefinitionError } from "./definition.js";

export type WorkflowFailure =
  | { readonly code: "deadlock" }
  | {
      readonly code: "unhandled-bpmn-error";
      readonly nodeId: string;
      readonly errorCode: string;
    }
  | {
      readonly code: "firing-rejected" | "no-matching-route";
      readonly nodeId: string;
    }
  | {
      readonly code:
        | "condition-error"
        | "invalid-multi-instance-input"
        | "invalid-decision-input"
        | "script-task-error"
        | "invalid-call-input"
        | "invalid-call-output";
      readonly nodeId: string;
      readonly message: string;
    };

export type WorkflowStatus = "running" | "completed" | "failed";

export interface WorkflowActivity {
  readonly id: string;
  readonly nodeId: string;
  readonly kind: WorkflowActivityKind;
  readonly iteration: number;
  readonly dueAt?: number;
  readonly reminderAt?: number;
  readonly scopeExecutionId?: string;
  readonly roundInputs?: Readonly<Record<string, EncodedProcessValue>>;
  readonly multiInstance?: {
    readonly roundId: string;
    readonly index: number;
    readonly item: string;
    readonly resourceId: string;
  };
}

export interface WorkflowScopeExecution {
  readonly id: string;
  readonly nodeId: string;
  readonly parentId?: string;
  readonly targetVersionId?: string;
  readonly fields: Readonly<Record<string, ValueKind>>;
  readonly data: ProcessData;
}

export interface WorkflowTimer {
  readonly activityId: string;
  readonly dueAt: number;
}

export interface WorkflowIntermediateTimer extends WorkflowTimer {
  readonly nodeId: string;
  readonly scopeExecutionId?: string;
}

export interface WorkflowScopeTimer extends WorkflowIntermediateTimer {
  readonly scopeExecutionId: string;
}

type ScopeWithdrawal = {
  readonly eventId: string;
  readonly scopeExecutionId?: string;
  readonly boundaryDueAt?: number;
  readonly errorThrowNodeId?: string;
  readonly withdrawnActivities: readonly WorkflowActivity[];
  readonly withdrawnTimers: readonly WorkflowIntermediateTimer[];
  readonly withdrawnScopeTimers: readonly WorkflowScopeTimer[];
  readonly withdrawnCalls?: readonly WorkflowCallExecution[];
};

export class WorkflowTimeError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowTimeError";
  }
}

function isUtcTimestamp(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_UTC_TIMESTAMP_MS &&
    value <= MAX_UTC_TIMESTAMP_MS
  );
}

function deadlineFrom(now: number | undefined, durationMs: number): number {
  const dueAt = requireTime(now) + durationMs;
  if (!isUtcTimestamp(dueAt))
    throw new WorkflowTimeError(
      "Timer due time is outside the supported UTC range",
    );
  return dueAt;
}

function requireTime(now: number | undefined): number {
  if (!isUtcTimestamp(now))
    throw new WorkflowTimeError(
      "Expected explicit UTC epoch milliseconds in years 0001–9999",
    );
  return now;
}

export class WorkflowActivityError extends Error {
  readonly code = "not-active";

  constructor(id: string) {
    super(`Activity ${id} is not active`);
    this.name = "WorkflowActivityError";
  }
}

export class WorkflowActivityResultError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowActivityResultError";
  }
}

type Progress =
  | { readonly status: "running" | "completed" }
  | { readonly status: "failed"; readonly failure: WorkflowFailure };

interface State {
  readonly progress: Progress;
  readonly reachedEnds: readonly string[];
  readonly marking: Marking;
  readonly loopIterations: ReadonlyMap<string, number>;
  readonly deadlines: ReadonlyMap<string, number>;
  readonly rounds: ReadonlyMap<string, MultiInstanceRound>;
  readonly scopeData: ReadonlyMap<string, ProcessData>;
}

class WorkflowInstance {
  readonly #state: State;
  readonly #definitionKey: string;

  readonly activities: readonly WorkflowActivity[];
  readonly scopeExecutions: readonly WorkflowScopeExecution[];
  readonly intermediateTimers: readonly WorkflowIntermediateTimer[];
  readonly scopeTimers: readonly WorkflowScopeTimer[];

  constructor(
    state: State,
    definitionKey: string,
    activities: readonly WorkflowActivity[],
    scopeExecutions: readonly WorkflowScopeExecution[],
    intermediateTimers: readonly WorkflowIntermediateTimer[],
    scopeTimers: readonly WorkflowScopeTimer[],
  ) {
    this.#state = state;
    this.#definitionKey = definitionKey;
    this.activities = activities;
    this.scopeExecutions = scopeExecutions;
    this.intermediateTimers = intermediateTimers;
    this.scopeTimers = scopeTimers;
    Object.freeze(this);
  }

  get status(): WorkflowStatus {
    return this.#state.progress.status;
  }

  get reachedEnds(): readonly string[] {
    return this.#state.reachedEnds;
  }

  get nextTimer(): WorkflowTimer | undefined {
    if (this.status !== "running") return undefined;
    let next: WorkflowTimer | undefined;
    for (const activity of this.activities) {
      const dueAt = activity.dueAt ?? activity.reminderAt;
      if (dueAt !== undefined && (next === undefined || dueAt < next.dueAt))
        next = { activityId: activity.id, dueAt };
    }
    for (const { activityId, dueAt } of [
      ...this.scopeTimers,
      ...this.intermediateTimers,
    ]) {
      if (next === undefined || dueAt < next.dueAt)
        next = { activityId, dueAt };
    }
    return next;
  }

  scopeDeadlines(
    scopeExecutionId: string | undefined,
  ): readonly WorkflowScopeTimer[] {
    const timers: WorkflowScopeTimer[] = [];
    for (let id = scopeExecutionId; id !== undefined; ) {
      const timer = this.scopeTimers.find(
        ({ scopeExecutionId }) => scopeExecutionId === id,
      );
      if (timer !== undefined) timers.push(timer);
      id = this.scopeExecutions.find((scope) => scope.id === id)?.parentId;
    }
    return timers;
  }

  effectiveDueAt(activity: WorkflowActivity): number | undefined {
    let dueAt = activity.dueAt;
    for (const timer of this.scopeDeadlines(activity.scopeExecutionId))
      dueAt = dueAt === undefined ? timer.dueAt : Math.min(dueAt, timer.dueAt);
    return dueAt;
  }

  get failure(): WorkflowFailure | undefined {
    const progress = this.#state.progress;
    return progress.status === "failed"
      ? Object.freeze({ ...progress.failure })
      : undefined;
  }

  snapshot(): string {
    return JSON.stringify({
      version: 1,
      definition: this.#definitionKey,
      progress: this.#state.progress,
      reachedEnds: this.#state.reachedEnds,
      marking: this.#state.marking.snapshot(),
      loopIterations: Object.fromEntries(this.#state.loopIterations),
      ...(this.#state.deadlines.size === 0
        ? {}
        : { deadlines: Object.fromEntries(this.#state.deadlines) }),
      ...(this.#state.rounds.size === 0
        ? {}
        : { rounds: Object.fromEntries(this.#state.rounds) }),
      ...(this.#state.scopeData.size === 0
        ? {}
        : {
            scopeData: Object.fromEntries(
              [...this.#state.scopeData].map(([id, data]) => [
                id,
                encodeScopeData(data),
              ]),
            ),
          }),
    });
  }
}

export type { WorkflowInstance };

export interface WorkflowDecision {
  readonly executionId: string;
  readonly nodeId: string;
  readonly tableId: string;
  readonly ruleId: string;
  readonly scopeExecutionId?: string;
}

export interface WorkflowScriptCompletion {
  readonly executionId: string;
  readonly nodeId: string;
  readonly scopeExecutionId?: string;
}

export interface WorkflowCallExecution {
  readonly nodeId: string;
  readonly executionId: string;
  readonly targetVersionId: string;
  readonly scopeExecutionId?: string;
}

export interface WorkflowModeledError {
  readonly errorCode: string;
  readonly throwNodeId: string;
  readonly scopeExecutionId?: string;
  readonly handlerNodeId?: string;
  readonly handlerExecutionId?: string;
  readonly handlerActivityId?: string;
}

export interface WorkflowAdvance {
  readonly instance: WorkflowInstance;
  readonly executedNodeId?: string;
  readonly activatedActivity?: WorkflowActivity;
  readonly activatedActivities?: readonly WorkflowActivity[];
  readonly completedActivity?: WorkflowActivity;
  readonly multiInstanceCompletion?: {
    readonly vote: boolean;
    readonly withdrawnActivities: readonly WorkflowActivity[];
  };
  readonly completionConditionError?: {
    readonly nodeId: string;
    readonly message: string;
  };
  readonly dataUpdates?: ProcessData;
  readonly decision?: WorkflowDecision;
  readonly script?: WorkflowScriptCompletion;
  readonly callStarted?: WorkflowCallExecution;
  readonly callReturn?: WorkflowCallExecution;
  readonly modeledError?: WorkflowModeledError;
  readonly termination?: ScopeWithdrawal;
}

export type WorkflowTimerResult =
  | {
      readonly status: "ignored" | "failed";
      readonly instance: WorkflowInstance;
    }
  | {
      readonly status: "fired";
      readonly instance: WorkflowInstance;
      readonly timer: WorkflowTimer;
      readonly executedNodeId: string;
      readonly termination?: ScopeWithdrawal;
    };

function encodeScopeData(
  data: ProcessData,
): Record<string, EncodedProcessValue> {
  return Object.fromEntries(
    Object.entries(data).flatMap(([field, value]) =>
      value === undefined ? [] : [[field, encodeProcessValue(value)]],
    ),
  );
}

function decodeScopeData(
  fields: Readonly<Record<string, ValueKind>>,
  data: unknown,
): ProcessData {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(decodeProcessData(fields, data)).flatMap(
        ([field, value]) =>
          value === undefined ? [] : [[field, Object.freeze(value)]],
      ),
    ),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function restoreProgress(value: unknown): Progress {
  if (isRecord(value)) {
    if (value.status === "running" || value.status === "completed")
      return { status: value.status };
    if (value.status === "failed" && isRecord(value.failure)) {
      if (
        value.failure.code === "unhandled-bpmn-error" &&
        typeof value.failure.nodeId === "string" &&
        typeof value.failure.errorCode === "string" &&
        value.failure.errorCode.trim() !== ""
      )
        return {
          status: "failed",
          failure: {
            code: "unhandled-bpmn-error",
            nodeId: value.failure.nodeId,
            errorCode: value.failure.errorCode,
          },
        };
      if (value.failure.code === "deadlock")
        return { status: "failed", failure: { code: "deadlock" } };
      if (
        (value.failure.code === "firing-rejected" ||
          value.failure.code === "no-matching-route") &&
        typeof value.failure.nodeId === "string"
      ) {
        return {
          status: "failed",
          failure: { code: value.failure.code, nodeId: value.failure.nodeId },
        };
      }
      if (
        (value.failure.code === "condition-error" ||
          value.failure.code === "invalid-multi-instance-input" ||
          value.failure.code === "invalid-decision-input" ||
          value.failure.code === "script-task-error" ||
          value.failure.code === "invalid-call-input" ||
          value.failure.code === "invalid-call-output") &&
        typeof value.failure.nodeId === "string" &&
        typeof value.failure.message === "string"
      ) {
        return {
          status: "failed",
          failure: {
            code: value.failure.code,
            nodeId: value.failure.nodeId,
            message: value.failure.message,
          },
        };
      }
    }
  }
  throw new TypeError("Invalid workflow snapshot progress");
}

function evaluateCondition(
  expression: CompiledExpression,
  data: ProcessData,
): boolean {
  const value = expression.evaluate(data);
  if (value.kind !== "boolean")
    throw new TypeError("Condition returned a non-boolean value");
  return value.value;
}

type CompiledDefinition = ReturnType<typeof compileDefinition>;

function activityId(token: TokenId): string {
  return `activity:${token}`;
}

function hasInputs(
  requiredInputs: readonly string[],
  data: ProcessData,
): boolean {
  return requiredInputs.every(
    (field) => Object.hasOwn(data, field) && data[field] !== undefined,
  );
}

export interface WaitingParallelJoin {
  readonly nodeId: string;
  readonly arrived: readonly string[];
  readonly waitingFor: readonly string[];
  readonly scopeExecutionId?: string;
}

export interface WorkflowOptions {
  readonly scriptEvaluators?: readonly ScriptEvaluator[];
}

export class Workflow {
  readonly #hasNoneStart: boolean;
  readonly #messageStarts: CompiledDefinition["messageStarts"];
  readonly #definitionKey: string;
  readonly #endIds: ReadonlySet<string>;
  readonly #net: PetriNet;
  readonly #steps: CompiledDefinition["steps"];
  readonly #loops: CompiledDefinition["loops"];
  readonly #activities: CompiledDefinition["activities"];
  readonly #scopes: CompiledDefinition["scopes"];
  readonly #parallelJoins: CompiledDefinition["parallelJoins"];
  readonly #scopeByNode: CompiledDefinition["scopeByNode"];
  readonly #rootFields: Readonly<Record<string, ValueKind>>;
  readonly #states = new WeakMap<WorkflowInstance, State>();

  constructor(definition: WorkflowDefinition, options: WorkflowOptions = {}) {
    const compiled = compileDefinition(
      definition,
      options.scriptEvaluators ?? [],
    );
    this.#definitionKey = compiled.key;
    this.#hasNoneStart = compiled.hasNoneStart;
    this.#messageStarts = compiled.messageStarts;
    this.#endIds = compiled.endIds;
    this.#net = new PetriNet(compiled.net);
    this.#steps = compiled.steps;
    this.#loops = compiled.loops;
    this.#activities = compiled.activities;
    this.#scopes = compiled.scopes;
    this.#parallelJoins = compiled.parallelJoins;
    this.#scopeByNode = compiled.scopeByNode;
    this.#rootFields = Object.freeze({ ...definition.fields });
  }

  start(): WorkflowInstance {
    if (!this.#hasNoneStart)
      throw new TypeError("Workflow has no None Start Event");
    return this.#startAt(initialPlace);
  }

  startMessage(
    type: MessageType,
    payload: unknown,
  ): { readonly instance: WorkflowInstance; readonly data: ProcessData } {
    const start = this.#messageStarts.get(messageTypeKey(type));
    if (start === undefined)
      throw new TypeError("Workflow has no matching Message Start Event");
    const data = bindMessagePayload(
      decodeMessagePayload(start.node.message, payload),
      start.node.bindings,
    );
    return { instance: this.#startAt(start.place), data };
  }

  #startAt(place: string): WorkflowInstance {
    return this.#newInstance({
      progress: { status: "running" },
      reachedEnds: [],
      marking: this.#net.initialMarking([{ place, count: 1 }]),
      loopIterations: new Map(),
      deadlines: new Map(),
      rounds: new Map(),
      scopeData: new Map(),
    });
  }

  waitingParallelJoins(
    instance: WorkflowInstance,
  ): readonly WaitingParallelJoin[] {
    const state = this.#states.get(instance);
    if (state === undefined)
      throw new TypeError("Instance belongs to a different workflow");
    if (instance.status !== "running") return [];
    const joins: WaitingParallelJoin[] = [];
    for (const { nodeId, inputs } of this.#parallelJoins) {
      const arrived: string[] = [];
      const waitingFor: string[] = [];
      for (const { source, place } of inputs) {
        (state.marking.count(place) > 0 ? arrived : waitingFor).push(source);
      }
      if (arrived.length === 0 || waitingFor.length === 0) continue;
      const owner = this.#scopeByNode.get(nodeId);
      const scope = instance.scopeExecutions.find(
        (execution) => execution.nodeId === owner,
      );
      joins.push({
        nodeId,
        arrived,
        waitingFor,
        ...(scope === undefined ? {} : { scopeExecutionId: scope.id }),
      });
    }
    return joins;
  }

  advance(
    instance: WorkflowInstance,
    rootData: ProcessData = {},
    options: { readonly now?: number } = {},
  ): WorkflowAdvance {
    const state = this.#states.get(instance);
    if (state === undefined)
      throw new TypeError("Instance belongs to a different workflow");
    if (state.progress.status !== "running") return { instance };

    const enabled = new Set(this.#net.enabledTransitions(state.marking));
    for (const step of this.#steps) {
      if (step.kind === "throw-error" && enabled.has(step.transitionId)) {
        const owner = this.#scopeByNode.get(step.nodeId);
        const origin = instance.scopeExecutions.find(
          ({ nodeId }) => nodeId === owner,
        );
        return this.#throwError(
          instance,
          state,
          step.nodeId,
          step.errorCode,
          origin,
        );
      }
      if (step.kind === "terminate" && enabled.has(step.transitionId))
        return this.#withdrawScope(instance, state, {
          scopeId: step.scopeId,
          eventId: step.nodeId,
          transitionId: step.transitionId,
        });
    }
    let waitingForInput = false;
    const scopedInputs = new Map<string, ProcessData>();
    for (const step of this.#steps) {
      if (step.kind === "terminate" || step.kind === "throw-error") continue;
      if (step.kind === "scope") {
        if (
          !enabled.has(step.transitionId) ||
          step.emptyPlaces.some((place) => state.marking.count(place) !== 0)
        )
          continue;
        const scope = this.#scopes.get(step.nodeId);
        if (scope === undefined)
          throw new TypeError("Missing Sub-Process plan");
        const timer = scope.timer;
        const deadlineChange =
          timer === undefined
            ? undefined
            : step.stage === "enter"
              ? {
                  activityId: `scope:${state.marking.nextTokenId}`,
                  dueAt: deadlineFrom(options.now, timer.durationMs),
                }
              : {
                  activityId: `scope:${state.marking.tokens(scope.waiting)[0]}`,
                };
        const call = scope.call;
        const parent = instance.scopeExecutions.find(
          ({ nodeId }) => nodeId === scope.parentNodeId,
        );
        const leaving = step.stage === "leave";
        const executionId = `scope:${leaving ? state.marking.tokens(scope.waiting)[0] : state.marking.nextTokenId}`;
        const callData = leaving
          ? (state.scopeData.get(executionId) ?? {})
          : parent === undefined
            ? rootData
            : this.#visibleScopeData(instance, parent, rootData);
        const updates = new Map<string, NonNullable<ProcessData[string]>>();
        if (call !== undefined) {
          for (const { source, target, kind } of leaving
            ? call.outputs
            : call.inputs) {
            const value = Object.hasOwn(callData, source)
              ? callData[source]
              : undefined;
            if (value?.kind !== kind) {
              return this.#fail(state, {
                code: leaving ? "invalid-call-output" : "invalid-call-input",
                nodeId: step.nodeId,
                message: `Expected ${kind} for ${source}`,
              });
            }
            updates.set(target, value);
          }
        }
        const scopeData =
          call === undefined || leaving
            ? state.scopeData
            : new Map(state.scopeData).set(
                executionId,
                Object.freeze(Object.fromEntries(updates)),
              );
        const advance = this.#fire(
          { ...state, scopeData },
          step.nodeId,
          step.transitionId,
          state.loopIterations,
          leaving,
          undefined,
          deadlineChange,
        );
        if (call === undefined || advance.instance.status === "failed")
          return advance;
        const occurrence: WorkflowCallExecution = {
          nodeId: step.nodeId,
          executionId,
          targetVersionId: call.targetVersionId,
          ...(parent === undefined ? {} : { scopeExecutionId: parent.id }),
        };
        return leaving
          ? {
              ...advance,
              dataUpdates: Object.fromEntries(updates),
              callReturn: occurrence,
            }
          : { ...advance, callStarted: occurrence };
      }
      const scopeNodeId = this.#scopeByNode.get(step.nodeId);
      let data = rootData;
      let scopeExecutionId: string | undefined;
      if (scopeNodeId !== undefined) {
        const scope = instance.scopeExecutions.find(
          ({ nodeId }) => nodeId === scopeNodeId,
        );
        if (scope === undefined) continue;
        scopeExecutionId = scope.id;
        const present = scopedInputs.get(scope.id);
        if (present !== undefined) data = present;
        else {
          data = this.#visibleScopeData(instance, scope, rootData);
          scopedInputs.set(scope.id, data);
        }
      }
      if (step.kind === "script") {
        if (!enabled.has(step.transitionId)) continue;
        return this.#runScript(state, step, data, scopeExecutionId);
      }
      if (step.kind === "decision") {
        if (!enabled.has(step.transitionId)) continue;
        return this.#decide(state, step, data, scopeExecutionId);
      }
      if (step.kind === "fire") {
        if (!enabled.has(step.transitionId)) continue;
        if (step.activity === undefined)
          return this.#fire(state, step.nodeId, step.transitionId);
        const plan = step.activity.multiInstance;
        let round: MultiInstanceRound | undefined;
        if (plan !== undefined) {
          const input = Object.hasOwn(data, plan.inputField)
            ? data[plan.inputField]
            : undefined;
          const error = validateRoundItems(plan, input);
          if (error !== undefined || input?.kind !== "string-list")
            return this.#fail(state, {
              code: "invalid-multi-instance-input",
              nodeId: step.nodeId,
              message: error ?? "Expected a string list",
            });
          round = {
            items: [...input.value],
            votes: input.value.map(() => null),
          };
        }
        if (!hasInputs(step.activity.requiredInputs, data)) {
          waitingForInput = true;
          continue;
        }
        const fields = step.activity.roundInputFields;
        if (round !== undefined && fields !== undefined) {
          const sharedInputs: [string, EncodedProcessValue][] = [];
          for (const [field, kind] of Object.entries(fields)) {
            const input = data[field];
            if (input?.kind !== kind)
              return this.#fail(state, {
                code: "invalid-multi-instance-input",
                nodeId: step.nodeId,
                message: `Expected ${kind} for ${field}`,
              });
            sharedInputs.push([field, encodeProcessValue(input)]);
          }
          round = { ...round, sharedInputs: Object.fromEntries(sharedInputs) };
        }
        return this.#activate(
          state,
          step.nodeId,
          step.transitionId,
          state.loopIterations,
          options.now,
          round,
        );
      }
      if (step.kind === "xor") {
        if (!enabled.has(step.guardTransitionId)) continue;
        try {
          const route = step.cases.find(({ condition }) =>
            evaluateCondition(condition, data),
          );
          const transitionId = route?.transitionId ?? step.defaultTransitionId;
          if (transitionId === undefined)
            return this.#fail(state, {
              code: "no-matching-route",
              nodeId: step.nodeId,
            });
          return this.#fire(state, step.nodeId, transitionId);
        } catch (cause) {
          return this.#conditionFailure(state, step.nodeId, cause);
        }
      }
      if (
        step.activity !== undefined &&
        state.marking.count(step.activity.place) > 0
      )
        continue;
      const active = enabled.has(step.iterationTransitionId);
      if (!active && !enabled.has(step.firstTransitionId)) continue;
      const count = state.loopIterations.get(step.nodeId) ?? 0;
      let execute: boolean;
      try {
        const belowMaximum = step.maximum === undefined || count < step.maximum;
        execute =
          belowMaximum &&
          ((!active && !step.testBefore) ||
            evaluateCondition(step.condition, data));
      } catch (cause) {
        return this.#conditionFailure(state, step.nodeId, cause);
      }
      if (
        execute &&
        step.activity !== undefined &&
        !hasInputs(step.activity.requiredInputs, data)
      ) {
        waitingForInput = true;
        continue;
      }
      if (execute && !Number.isSafeInteger(count + 1)) {
        return this.#fail(state, {
          code: "firing-rejected",
          nodeId: step.nodeId,
        });
      }
      const iterations = new Map(state.loopIterations);
      if (execute) {
        iterations.set(step.nodeId, count + 1);
        const transition = active
          ? step.iterationTransitionId
          : step.firstTransitionId;
        return step.activity === undefined
          ? this.#fire(state, step.nodeId, transition, iterations)
          : this.#activate(state, step.nodeId, transition, iterations);
      }
      iterations.delete(step.nodeId);
      return this.#fire(
        state,
        step.nodeId,
        active ? step.exitId : step.firstExitId,
        iterations,
        false,
      );
    }
    if (
      waitingForInput ||
      instance.activities.length > 0 ||
      instance.intermediateTimers.length > 0
    )
      return { instance };
    return this.#fail(state, { code: "deadlock" });
  }

  #throwError(
    instance: WorkflowInstance,
    state: State,
    nodeId: string,
    errorCode: string,
    origin: WorkflowScopeExecution | undefined,
  ): WorkflowAdvance {
    const modeledError: WorkflowModeledError = {
      errorCode,
      throwNodeId: nodeId,
      ...(origin === undefined ? {} : { scopeExecutionId: origin.id }),
    };
    for (
      let execution = origin;
      execution !== undefined;
      execution = instance.scopeExecutions.find(
        ({ id }) => id === execution?.parentId,
      )
    ) {
      const handler = this.#scopes
        .get(execution.nodeId)
        ?.call?.errorHandlers.get(errorCode);
      if (handler === undefined) continue;
      const interrupted = this.#withdrawScope(instance, state, {
        ...handler,
        scopeId: execution.nodeId,
        errorThrowNodeId: nodeId,
      });
      return {
        ...interrupted,
        modeledError: {
          ...modeledError,
          handlerNodeId: handler.eventId,
          handlerExecutionId: execution.id,
        },
      };
    }
    return {
      executedNodeId: nodeId,
      modeledError,
      instance: this.#newInstance({
        ...state,
        progress: {
          status: "failed",
          failure: { code: "unhandled-bpmn-error", nodeId, errorCode },
        },
        marking: this.#net.clearPlaces(
          state.marking,
          new Set(state.marking.snapshot().places.map(({ place }) => place)),
        ),
        deadlines: new Map(),
        rounds: new Map(),
        loopIterations: new Map(),
      }),
      termination: {
        eventId: nodeId,
        errorThrowNodeId: nodeId,
        withdrawnActivities: instance.activities,
        withdrawnTimers: instance.intermediateTimers,
        withdrawnScopeTimers: instance.scopeTimers,
        withdrawnCalls: instance.scopeExecutions.flatMap(
          ({ id, nodeId, targetVersionId, parentId }) =>
            targetVersionId === undefined
              ? []
              : [
                  {
                    nodeId,
                    executionId: id,
                    targetVersionId,
                    ...(parentId === undefined
                      ? {}
                      : { scopeExecutionId: parentId }),
                  },
                ],
        ),
      },
    };
  }

  #withdrawScope(
    instance: WorkflowInstance,
    state: State,
    transition: {
      readonly scopeId: string;
      readonly eventId: string;
      readonly transitionId: string;
      readonly boundaryDueAt?: number;
      readonly errorThrowNodeId?: string;
    },
  ): WorkflowAdvance {
    const { scopeId, eventId, transitionId, boundaryDueAt, errorThrowNodeId } =
      transition;
    const scope = this.#scopes.get(scopeId);
    const execution = instance.scopeExecutions.find(
      ({ nodeId }) => nodeId === scopeId,
    );
    if (scope === undefined || execution === undefined)
      throw new TypeError("Scope withdrawal requires an active execution");
    const fired = this.#net.fire(state.marking, transitionId);
    if (fired.status === "rejected")
      return this.#fail(state, {
        code: "firing-rejected",
        nodeId: eventId,
      });

    const places = new Set(scope.childPlaces);
    const withdrawnCalls = instance.scopeExecutions.flatMap(
      ({ id, nodeId, targetVersionId, parentId }) => {
        const plan = this.#scopes.get(nodeId);
        if (
          targetVersionId === undefined ||
          (id !== execution.id &&
            (plan === undefined || !places.has(plan.waiting)))
        )
          return [];
        return [
          {
            nodeId,
            executionId: id,
            targetVersionId,
            ...(parentId === undefined ? {} : { scopeExecutionId: parentId }),
          },
        ];
      },
    );
    const deadlines = new Map(state.deadlines);
    const rounds = new Map(state.rounds);
    const loopIterations = new Map(state.loopIterations);
    const withdrawnScopeTimers = instance.scopeTimers.filter(
      ({ nodeId, scopeExecutionId }) => {
        const plan = this.#scopes.get(nodeId);
        return (
          scopeExecutionId === execution.id ||
          (plan !== undefined && places.has(plan.waiting))
        );
      },
    );
    for (const timer of withdrawnScopeTimers)
      deadlines.delete(timer.activityId);
    const withdrawnNodes = new Set<string>();
    for (const plan of this.#activities.values()) {
      if (!places.has(plan.place)) continue;
      withdrawnNodes.add(plan.nodeId);
      for (const token of state.marking.tokens(plan.place)) {
        const id = activityId(token);
        deadlines.delete(id);
        rounds.delete(id);
      }
    }
    for (const [nodeId, place] of this.#loops) {
      if (places.has(place)) loopIterations.delete(nodeId);
    }
    return {
      executedNodeId: eventId,
      instance: this.#newInstance({
        ...state,
        marking: this.#net.clearPlaces(fired.marking, places),
        deadlines,
        rounds,
        loopIterations,
      }),
      termination: {
        eventId,
        scopeExecutionId: execution.id,
        ...(boundaryDueAt === undefined ? {} : { boundaryDueAt }),
        ...(errorThrowNodeId === undefined ? {} : { errorThrowNodeId }),
        withdrawnScopeTimers,
        ...(withdrawnCalls.length === 0 ? {} : { withdrawnCalls }),
        withdrawnActivities: instance.activities.filter(({ nodeId }) =>
          withdrawnNodes.has(nodeId),
        ),
        withdrawnTimers: instance.intermediateTimers.filter(({ nodeId }) =>
          withdrawnNodes.has(nodeId),
        ),
      },
    };
  }

  #runScript(
    state: State,
    step: Extract<CompiledDefinition["steps"][number], { kind: "script" }>,
    data: ProcessData,
    scopeExecutionId: string | undefined,
  ): WorkflowAdvance {
    const { nodeId, inputPlace, transitionId, inputs, output, evaluate } = step;
    const token = state.marking.tokens(inputPlace)[0];
    if (token === undefined)
      return this.#fail(state, { code: "firing-rejected", nodeId });
    let dataUpdates: ProcessData;
    try {
      const values = inputs.map(({ name, kind, source }) => {
        const value = Object.hasOwn(data, source) ? data[source] : undefined;
        if (value?.kind !== kind)
          throw new TypeError(
            `Expected a ${kind} value for script input ${name}`,
          );
        return [
          name,
          encodeProcessValue(
            decodeProcessValue(kind, encodeProcessValue(value)),
          ),
        ] as const;
      });
      dataUpdates = {
        [output.target]: decodeProcessValue(
          output.kind,
          evaluate(Object.fromEntries(values)),
        ),
      };
    } catch (cause) {
      return this.#fail(state, {
        code: "script-task-error",
        nodeId,
        message:
          cause instanceof Error ? cause.message : "Script evaluation failed",
      });
    }
    const fired = this.#fire(
      state,
      nodeId,
      transitionId,
      state.loopIterations,
      true,
      [{ place: inputPlace, tokens: [token] }],
    );
    if (fired.instance.status === "failed") return fired;
    return {
      ...fired,
      dataUpdates,
      script: {
        executionId: activityId(token),
        nodeId,
        ...(scopeExecutionId === undefined ? {} : { scopeExecutionId }),
      },
    };
  }

  #decide(
    state: State,
    step: Extract<CompiledDefinition["steps"][number], { kind: "decision" }>,
    data: ProcessData,
    scopeExecutionId: string | undefined,
  ): WorkflowAdvance {
    const { nodeId, decision, inputPlace, transitionId } = step;
    const { inputField, rules, outputField, tableId } = decision;
    const input = Object.hasOwn(data, inputField)
      ? data[inputField]
      : undefined;
    const invalid = () =>
      this.#fail(state, {
        code: "invalid-decision-input",
        nodeId,
        message: `Expected a valid decimal in field ${inputField}`,
      });
    if (input?.kind !== "decimal") return invalid();
    let rule: (typeof rules)[number] | undefined;
    try {
      const value = decodeProcessValue("decimal", input.value);
      rule = rules.find((entry) => matchesInterval(value, entry));
    } catch (cause) {
      if (cause instanceof ValueError) return invalid();
      throw cause;
    }
    if (rule === undefined) return invalid();
    const token = state.marking.tokens(inputPlace)[0];
    if (token === undefined)
      return this.#fail(state, { code: "firing-rejected", nodeId });
    const fired = this.#fire(
      state,
      nodeId,
      transitionId,
      state.loopIterations,
      true,
      [{ place: inputPlace, tokens: [token] }],
    );
    if (fired.instance.status === "failed") return fired;
    return {
      ...fired,
      dataUpdates: {
        [outputField]: { kind: "string-list", value: rule.output },
      },
      decision: {
        executionId: activityId(token),
        nodeId,
        tableId,
        ruleId: rule.id,
        ...(scopeExecutionId === undefined ? {} : { scopeExecutionId }),
      },
    };
  }

  #visibleScopeData(
    instance: WorkflowInstance,
    scope: WorkflowScopeExecution,
    rootData: ProcessData,
  ): ProcessData {
    const local: [string, ProcessData[string]][] = [];
    let isolated = false;
    for (
      let execution: WorkflowScopeExecution | undefined = scope;
      execution !== undefined;
    ) {
      local.push(...Object.entries(execution.data));
      if (execution.targetVersionId !== undefined) {
        isolated = true;
        break;
      }
      const parentId: string | undefined = execution.parentId;
      execution = instance.scopeExecutions.find(({ id }) => id === parentId);
    }
    const root = isolated
      ? []
      : Object.entries(rootData).filter(([id]) =>
          Object.hasOwn(this.#rootFields, id),
        );
    return Object.fromEntries([...root, ...local]);
  }

  writeScopeData(
    instance: WorkflowInstance,
    executionId: string,
    updates: ProcessData,
  ): WorkflowInstance {
    const state = this.#states.get(instance);
    const scope = instance.scopeExecutions.find(({ id }) => id === executionId);
    if (
      state === undefined ||
      state.progress.status !== "running" ||
      scope === undefined
    )
      throw new TypeError("Scope execution is not active in this workflow");
    for (const [name, value] of Object.entries(updates))
      if (
        value !== undefined &&
        (!Object.hasOwn(scope.fields, name) ||
          scope.fields[name] !== value.kind)
      )
        throw new TypeError(`Invalid Sub-Process field or value kind: ${name}`);
    const validated = decodeScopeData(scope.fields, encodeScopeData(updates));
    const data = Object.freeze({ ...scope.data, ...validated });
    const scopeData = new Map(state.scopeData).set(executionId, data);
    return this.#newInstance({ ...state, scopeData });
  }

  faultServiceActivity(
    instance: WorkflowInstance,
    id: string,
    errorCode: string,
  ): WorkflowAdvance {
    const waiting = this.#waitingActivity(instance, id);
    if (waiting === undefined) throw new WorkflowActivityError(id);
    const { state, activity, plan, token } = waiting;
    if (!plan.serviceErrors?.codes.has(errorCode))
      throw new WorkflowActivityResultError(
        "Service Task did not declare this BPMN Error code",
      );
    const handler = plan.serviceErrors.handlers.get(errorCode);
    if (handler === undefined) {
      const origin = instance.scopeExecutions.find(
        ({ id }) => id === activity.scopeExecutionId,
      );
      return this.#throwError(instance, state, plan.nodeId, errorCode, origin);
    }

    let iterations = state.loopIterations;
    if (iterations.has(plan.nodeId)) {
      const remaining = new Map(iterations);
      remaining.delete(plan.nodeId);
      iterations = remaining;
    }
    const fired = this.#fire(
      state,
      handler.eventId,
      handler.transitionId,
      iterations,
      true,
      [{ place: plan.place, tokens: [token] }],
      { activityId: id },
    );
    if (fired.instance.status === "failed") return fired;
    return {
      ...fired,
      modeledError: {
        errorCode,
        throwNodeId: activity.nodeId,
        ...(activity.scopeExecutionId === undefined
          ? {}
          : { scopeExecutionId: activity.scopeExecutionId }),
        handlerNodeId: handler.eventId,
        handlerActivityId: id,
      },
      termination: {
        eventId: handler.eventId,
        errorThrowNodeId: activity.nodeId,
        withdrawnActivities: [activity],
        withdrawnTimers: [],
        withdrawnScopeTimers: [],
      },
    };
  }

  completeActivity(
    instance: WorkflowInstance,
    id: string,
    result?: boolean,
  ): WorkflowAdvance {
    const waiting = this.#waitingActivity(instance, id);
    if (waiting === undefined) throw new WorkflowActivityError(id);
    const { state, activity, plan, token } = waiting;
    if (
      activity.multiInstance !== undefined &&
      plan.multiInstance !== undefined
    ) {
      if (typeof result !== "boolean")
        throw new WorkflowActivityResultError(
          "A Multi-Instance activity requires one boolean result",
        );
      const { roundId, index } = activity.multiInstance;
      const round = state.rounds.get(roundId);
      if (round === undefined) throw new WorkflowActivityError(id);
      const condition = plan.completionCondition;
      let conditionMet = false;
      if (condition !== undefined) {
        try {
          conditionMet = evaluateCondition(condition.expression, {
            [condition.outputItem]: { kind: "boolean", value: result },
          });
        } catch (cause) {
          return {
            instance,
            completionConditionError: {
              nodeId: plan.nodeId,
              message: cause instanceof Error ? cause.message : String(cause),
            },
          };
        }
      }
      const votes = [...round.votes];
      votes[index] = result;
      const rounds = new Map(state.rounds);
      const acceptedVotes = votes.filter((vote) => vote !== null);
      if (!conditionMet && acceptedVotes.length !== votes.length) {
        rounds.set(roundId, { ...round, votes });
        const next = this.#newInstance({ ...state, rounds });
        return {
          instance: next,
          completedActivity: activity,
          ...(plan.multiInstance.sequential
            ? { activatedActivities: this.#roundActivities(next, roundId) }
            : {}),
        };
      }
      rounds.delete(roundId);
      const fired = this.#fire(
        state,
        plan.nodeId,
        plan.completeTransitionId,
        state.loopIterations,
        true,
        [{ place: plan.place, tokens: [token] }],
        undefined,
        rounds,
      );
      if (fired.instance.status === "failed") return fired;
      return {
        ...fired,
        completedActivity: activity,
        ...(conditionMet
          ? {
              multiInstanceCompletion: {
                vote: result,
                withdrawnActivities: this.#roundActivities(
                  instance,
                  roundId,
                ).filter(({ id }) => id !== activity.id),
              },
            }
          : {}),
        dataUpdates: {
          [plan.multiInstance.outputField]: {
            kind: "boolean-list",
            value: Object.freeze(acceptedVotes),
          },
        },
      };
    }
    if (result !== undefined)
      throw new WorkflowActivityResultError(
        "A single activity does not accept a workflow result",
      );
    return this.#fire(
      state,
      plan.nodeId,
      plan.completeTransitionId,
      state.loopIterations,
      true,
      [{ place: plan.place, tokens: [token] }],
      { activityId: id },
    );
  }

  fireDueTimer(
    instance: WorkflowInstance,
    now: number,
    id = instance.nextTimer?.activityId,
  ): WorkflowTimerResult {
    const time = requireTime(now);
    const state = this.#states.get(instance);
    if (state === undefined)
      throw new TypeError("Instance belongs to a different workflow");
    if (state.progress.status !== "running" || id === undefined)
      return { status: "ignored", instance };
    const dueAt = state.deadlines.get(id);
    if (dueAt === undefined || time < dueAt)
      return { status: "ignored", instance };

    const intermediate = instance.intermediateTimers.find(
      ({ activityId }) => activityId === id,
    );
    const scopeCandidate = instance.scopeTimers.find(
      ({ activityId }) => activityId === id,
    );
    const activity = instance.activities.find((entry) => entry.id === id);
    const scopeDeadline = instance
      .scopeDeadlines(
        scopeCandidate?.scopeExecutionId ??
          intermediate?.scopeExecutionId ??
          (activity?.reminderAt === undefined
            ? undefined
            : activity.scopeExecutionId),
      )
      .findLast(({ dueAt }) => dueAt <= time);
    if (scopeDeadline !== undefined) {
      const plan = this.#scopes.get(scopeDeadline.nodeId)?.timer;
      if (plan === undefined)
        throw new TypeError("Scope timer has no matching plan");
      const withdrawn = this.#withdrawScope(instance, state, {
        scopeId: scopeDeadline.nodeId,
        eventId: plan.nodeId,
        transitionId: plan.transitionId,
        boundaryDueAt: scopeDeadline.dueAt,
      });
      return withdrawn.termination === undefined
        ? { status: "failed", instance: withdrawn.instance }
        : {
            status: "fired",
            instance: withdrawn.instance,
            timer: {
              activityId: scopeDeadline.activityId,
              dueAt: scopeDeadline.dueAt,
            },
            executedNodeId: plan.nodeId,
            termination: withdrawn.termination,
          };
    }

    const nodeId = intermediate?.nodeId ?? activity?.nodeId;
    const plan =
      nodeId === undefined ? undefined : this.#activities.get(nodeId);
    const timer = plan?.timer;
    const token =
      plan === undefined
        ? undefined
        : state.marking
            .tokens(plan.place)
            .find((token) => activityId(token) === id);
    if (plan === undefined || timer === undefined || token === undefined)
      throw new TypeError("Workflow timer has no matching activation");

    const fired = this.#fire(
      state,
      timer.nodeId,
      timer.transitionId,
      state.loopIterations,
      true,
      timer.interrupting === false
        ? []
        : [{ place: plan.place, tokens: [token] }],
      { activityId: id },
    ).instance;
    return fired.status === "failed"
      ? { status: "failed", instance: fired }
      : {
          status: "fired",
          instance: fired,
          timer: { activityId: id, dueAt },
          executedNodeId: timer.nodeId,
        };
  }

  #waitingActivity(instance: WorkflowInstance, id: string | undefined) {
    const state = this.#states.get(instance);
    if (state === undefined)
      throw new TypeError("Instance belongs to a different workflow");
    if (state.progress.status !== "running" || id === undefined) return;
    const activity = instance.activities.find((entry) => entry.id === id);
    if (activity === undefined) return;
    const plan = this.#activities.get(activity.nodeId);
    if (plan === undefined) return;
    const token = state.marking
      .tokens(plan.place)
      .find(
        (token) =>
          activityId(token) === (activity.multiInstance?.roundId ?? id),
      );
    return token === undefined ? undefined : { state, activity, plan, token };
  }

  #activate(
    state: State,
    nodeId: string,
    transitionId: string,
    iterations = state.loopIterations,
    now?: number,
    round?: MultiInstanceRound,
  ): WorkflowAdvance {
    const id = activityId(state.marking.nextTokenId);
    const timer = this.#activities.get(nodeId)?.timer;
    const dueAt =
      timer === undefined ? undefined : deadlineFrom(now, timer.durationMs);
    const rounds =
      round === undefined ? state.rounds : new Map(state.rounds).set(id, round);
    const result = this.#fire(
      state,
      nodeId,
      transitionId,
      iterations,
      false,
      undefined,
      dueAt === undefined ? undefined : { activityId: id, dueAt },
      rounds,
    );
    if (result.instance.status === "failed") return result;
    if (round !== undefined)
      return {
        ...result,
        activatedActivities: this.#roundActivities(result.instance, id),
      };
    if (this.#activities.get(nodeId)?.kind === "intermediateTimer")
      return result;
    const activity = result.instance.activities.find(
      (entry) => entry.id === id,
    );
    if (activity === undefined)
      throw new Error("Activity activation did not yield a waiting occurrence");
    return { ...result, activatedActivity: activity };
  }

  #roundActivities(instance: WorkflowInstance, id: string) {
    return Object.freeze(
      instance.activities.filter(
        ({ multiInstance }) => multiInstance?.roundId === id,
      ),
    );
  }

  #fail(state: State, failure: WorkflowFailure): WorkflowAdvance {
    return {
      instance: this.#newInstance({
        ...state,
        progress: { status: "failed", failure },
      }),
    };
  }

  #conditionFailure(
    state: State,
    nodeId: string,
    cause: unknown,
  ): WorkflowAdvance {
    return this.#fail(state, {
      code: "condition-error",
      nodeId,
      message:
        cause instanceof Error
          ? cause.message
          : "Could not evaluate workflow condition",
    });
  }

  #fire(
    state: State,
    nodeId: string,
    transitionId: string,
    loopIterations = state.loopIterations,
    countsAsExecution = true,
    binding?: readonly PlaceTokens[],
    deadlineChange?: { readonly activityId: string; readonly dueAt?: number },
    rounds = state.rounds,
  ): WorkflowAdvance {
    const result = this.#net.fire(state.marking, transitionId, binding);
    if (result.status === "rejected")
      return this.#fail(state, { code: "firing-rejected", nodeId });
    const reachedEnds = this.#endIds.has(nodeId)
      ? [...state.reachedEnds, nodeId]
      : state.reachedEnds;
    const completed = reachedEnds.length > 0 && result.marking.size === 0;
    let deadlines = state.deadlines;
    if (deadlineChange !== undefined) {
      const updated = new Map(deadlines);
      if (deadlineChange.dueAt === undefined)
        updated.delete(deadlineChange.activityId);
      else updated.set(deadlineChange.activityId, deadlineChange.dueAt);
      deadlines = updated;
    }
    return {
      ...(countsAsExecution ? { executedNodeId: nodeId } : {}),
      instance: this.#newInstance({
        progress: { status: completed ? "completed" : "running" },
        reachedEnds,
        marking: result.marking,
        loopIterations,
        deadlines,
        rounds,
        scopeData: state.scopeData,
      }),
    };
  }

  restore(snapshot: string): WorkflowInstance {
    const value: unknown = JSON.parse(snapshot);
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      value.definition !== this.#definitionKey
    ) {
      throw new TypeError(
        "Workflow snapshot does not match the definition and format",
      );
    }
    const progress = restoreProgress(value.progress);
    const marking = this.#net.restoreMarking(value.marking);
    if (!Array.isArray(value.reachedEnds))
      throw new TypeError("Invalid workflow snapshot end events");
    const ends: readonly unknown[] = value.reachedEnds;
    const reachedEnds = ends.map((id) => {
      if (typeof id !== "string" || !this.#endIds.has(id)) {
        throw new TypeError("Unknown end event in workflow snapshot");
      }
      return id;
    });
    const isConsistent =
      progress.status === "completed"
        ? reachedEnds.length > 0 && marking.size === 0
        : progress.status === "failed" &&
            progress.failure.code === "unhandled-bpmn-error"
          ? marking.size === 0
          : marking.size > 0;
    if (!isConsistent)
      throw new TypeError(
        "Workflow snapshot progress does not match its state",
      );
    const rawIterations = value.loopIterations ?? {};
    if (!isRecord(rawIterations))
      throw new TypeError("Invalid activity loop snapshot");
    const loopIterations = new Map<string, number>();
    const loopTokenCount = (id: string, place: string): number => {
      const activity = this.#activities.get(id);
      return (
        marking.count(place) +
        (activity === undefined ? 0 : marking.count(activity.place))
      );
    };
    for (const [id, count] of Object.entries(rawIterations)) {
      const place = this.#loops.get(id);
      if (
        place === undefined ||
        loopTokenCount(id, place) !== 1 ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 1
      ) {
        throw new TypeError("Activity loop state does not match its marking");
      }
      loopIterations.set(id, count);
    }
    for (const [id, place] of this.#loops) {
      if (loopTokenCount(id, place) > 0 && !loopIterations.has(id)) {
        throw new TypeError("Activity loop iteration count is missing");
      }
    }
    const rawDeadlines = Object.hasOwn(value, "deadlines")
      ? value.deadlines
      : {};
    if (!isRecord(rawDeadlines))
      throw new TypeError("Invalid workflow timer snapshot");
    const deadlines = new Map<string, number>();
    const activeScopes = this.#activeScopes(marking);
    const restoreDeadline = (id: string, durationMs: number) => {
      const dueAt = rawDeadlines[id];
      if (
        !Object.hasOwn(rawDeadlines, id) ||
        !isUtcTimestamp(dueAt) ||
        dueAt - durationMs < MIN_UTC_TIMESTAMP_MS
      )
        throw new TypeError(
          "Missing or invalid due time for a waiting activity",
        );
      deadlines.set(id, dueAt);
    };
    for (const { id, plan } of activeScopes.values()) {
      if (plan.timer !== undefined) restoreDeadline(id, plan.timer.durationMs);
    }
    for (const { timer, place } of this.#activities.values()) {
      if (timer === undefined) continue;
      for (const token of marking.tokens(place)) {
        const id = activityId(token);
        // A reminder can be consumed while its task token remains active.
        if (timer.interrupting !== false || Object.hasOwn(rawDeadlines, id))
          restoreDeadline(id, timer.durationMs);
      }
    }
    if (Object.keys(rawDeadlines).length !== deadlines.size)
      throw new TypeError("Workflow timer state does not match its marking");
    const rawRounds = Object.hasOwn(value, "rounds") ? value.rounds : {};
    if (!isRecord(rawRounds))
      throw new TypeError("Invalid workflow Multi-Instance snapshot");
    const rounds = new Map<string, MultiInstanceRound>();
    for (const activity of this.#activities.values()) {
      if (activity.multiInstance === undefined) continue;
      for (const token of marking.tokens(activity.place)) {
        const id = activityId(token);
        rounds.set(
          id,
          restoreRound(
            activity.multiInstance,
            rawRounds[id],
            activity.roundInputFields,
          ),
        );
      }
    }
    if (Object.keys(rawRounds).length !== rounds.size)
      throw new TypeError(
        "Multi-Instance round state does not match its marking",
      );
    const rawScopeData = Object.hasOwn(value, "scopeData")
      ? value.scopeData
      : {};
    if (!isRecord(rawScopeData))
      throw new TypeError("Invalid workflow scope data snapshot");
    const byId = new Map(
      [...activeScopes.values()].map(({ id, plan }) => [id, plan.fields]),
    );
    const scopeData = new Map<string, ProcessData>();
    for (const [id, data] of Object.entries(rawScopeData)) {
      const fields = byId.get(id);
      if (fields === undefined)
        throw new TypeError("Stored scope data has no active execution");
      scopeData.set(id, decodeScopeData(fields, data));
    }
    return this.#newInstance({
      progress,
      marking,
      reachedEnds,
      loopIterations,
      deadlines,
      rounds,
      scopeData,
    });
  }

  #activeScopes(
    marking: Marking,
  ): Map<string, { id: string; plan: ScopePlan }> {
    const active = new Map<string, { id: string; plan: ScopePlan }>();
    for (const plan of this.#scopes.values()) {
      const tokens = marking.tokens(plan.waiting);
      const token = tokens[0];
      if (
        tokens.length > 1 ||
        (token === undefined &&
          plan.childPlaces.some((place) => marking.count(place) > 0))
      )
        throw new TypeError(
          "Invalid Sub-Process executions in the workflow marking",
        );
      if (token !== undefined)
        active.set(plan.nodeId, { id: `scope:${token}`, plan });
    }
    return active;
  }

  #newInstance(state: State): WorkflowInstance {
    const active = this.#activeScopes(state.marking);
    const scopeData = new Map<string, ProcessData>();
    const scopeExecutions: WorkflowScopeExecution[] = [];
    const scopeTimers: WorkflowScopeTimer[] = [];
    for (const { id, plan } of active.values()) {
      if (plan.timer !== undefined) {
        const dueAt = state.deadlines.get(id);
        if (dueAt === undefined)
          throw new TypeError("Active scope timer has no due time");
        scopeTimers.push(
          Object.freeze({
            activityId: id,
            nodeId: plan.nodeId,
            scopeExecutionId: id,
            dueAt,
          }),
        );
      }
      const data = state.scopeData.get(id);
      if (data !== undefined) scopeData.set(id, data);
      const parent =
        plan.parentNodeId === undefined
          ? undefined
          : active.get(plan.parentNodeId);
      scopeExecutions.push(
        Object.freeze({
          id,
          nodeId: plan.nodeId,
          fields: plan.fields,
          ...(plan.call === undefined
            ? {}
            : { targetVersionId: plan.call.targetVersionId }),
          data: data ?? Object.freeze({}),
          ...(parent === undefined ? {} : { parentId: parent.id }),
        }),
      );
    }
    const immutable = {
      ...state,
      scopeData,
      reachedEnds: Object.freeze([...state.reachedEnds]),
    };
    const activities: WorkflowActivity[] = [];
    const intermediateTimers: WorkflowIntermediateTimer[] = [];
    for (const plan of this.#activities.values()) {
      const iteration = state.loopIterations.get(plan.nodeId) ?? 1;
      const scopeNodeId = this.#scopeByNode.get(plan.nodeId);
      const scopeExecutionId =
        scopeNodeId === undefined ? undefined : active.get(scopeNodeId)?.id;
      const scope = scopeExecutionId === undefined ? {} : { scopeExecutionId };
      for (const token of state.marking.tokens(plan.place)) {
        const id = activityId(token);
        const dueAt = state.deadlines.get(id);
        if (
          plan.kind === "intermediateTimer" ||
          (plan.kind === "messageCatch" && plan.timer !== undefined)
        ) {
          if (dueAt === undefined)
            throw new TypeError("Intermediate Timer has no due time");
          intermediateTimers.push(
            Object.freeze({
              activityId: id,
              nodeId: plan.nodeId,
              dueAt,
              ...scope,
            }),
          );
          if (plan.kind === "intermediateTimer") continue;
        }
        if (plan.multiInstance !== undefined) {
          const round = state.rounds.get(id);
          if (round === undefined)
            throw new TypeError("Missing waiting Multi-Instance round");
          for (const [index, item] of round.items.entries()) {
            if (round.votes[index] !== null) continue;
            const resourceId = roundRole(plan.multiInstance, item);
            if (resourceId === undefined)
              throw new TypeError("Missing resource for a Multi-Instance item");
            activities.push(
              Object.freeze({
                id: `${id}:${index}`,
                nodeId: plan.nodeId,
                kind: plan.kind,
                iteration,
                ...scope,
                ...(round.sharedInputs === undefined
                  ? {}
                  : {
                      roundInputs: Object.freeze({
                        ...round.sharedInputs,
                        [plan.multiInstance.inputField]: Object.freeze([
                          ...round.items,
                        ]),
                      }),
                    }),
                multiInstance: Object.freeze({
                  roundId: id,
                  index,
                  item,
                  resourceId,
                }),
              }),
            );
            if (plan.multiInstance.sequential) break;
          }
          continue;
        }
        activities.push(
          Object.freeze({
            id,
            nodeId: plan.nodeId,
            kind: plan.kind,
            iteration,
            ...scope,
            ...(dueAt === undefined
              ? {}
              : plan.timer?.interrupting === false
                ? { reminderAt: dueAt }
                : { dueAt }),
          }),
        );
      }
    }
    const instance = new WorkflowInstance(
      immutable,
      this.#definitionKey,
      Object.freeze(activities),
      Object.freeze(scopeExecutions),
      Object.freeze(intermediateTimers),
      Object.freeze(scopeTimers),
    );
    this.#states.set(instance, immutable);
    return instance;
  }
}
