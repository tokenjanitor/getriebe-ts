import type { CompiledExpression } from "@getriebe/expressions";
import { type Marking, PetriNet } from "@getriebe/petri";
import type { ProcessData } from "@getriebe/process-values";
import {
  compileDefinition,
  initialPlace,
  type WorkflowDefinition,
} from "./definition.js";

export type {
  ActivityLoop,
  SequenceFlow,
  WorkflowDefinition,
  WorkflowDefinitionErrorCode,
  WorkflowExpression,
  WorkflowNode,
} from "./definition.js";
export { WorkflowDefinitionError } from "./definition.js";

export type WorkflowFailure =
  | { readonly code: "deadlock" }
  | {
      readonly code: "firing-rejected" | "no-matching-route";
      readonly nodeId: string;
    }
  | {
      readonly code: "condition-error";
      readonly nodeId: string;
      readonly message: string;
    };

export type WorkflowStatus = "running" | "completed" | "failed";

type Progress =
  | { readonly status: "running" | "completed" }
  | { readonly status: "failed"; readonly failure: WorkflowFailure };

interface State {
  readonly progress: Progress;
  readonly reachedEnds: readonly string[];
  readonly marking: Marking;
  readonly loopIterations: ReadonlyMap<string, number>;
}

class WorkflowInstance {
  readonly #state: State;
  readonly #definitionKey: string;

  constructor(state: State, definitionKey: string) {
    this.#state = state;
    this.#definitionKey = definitionKey;
    Object.freeze(this);
  }

  get status(): WorkflowStatus {
    return this.#state.progress.status;
  }

  get reachedEnds(): readonly string[] {
    return this.#state.reachedEnds;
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
    });
  }
}

export type { WorkflowInstance };

export interface WorkflowAdvance {
  readonly instance: WorkflowInstance;
  readonly executedNodeId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function restoreProgress(value: unknown): Progress {
  if (isRecord(value)) {
    if (value.status === "running" || value.status === "completed")
      return { status: value.status };
    if (value.status === "failed" && isRecord(value.failure)) {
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
        value.failure.code === "condition-error" &&
        typeof value.failure.nodeId === "string" &&
        typeof value.failure.message === "string"
      ) {
        return {
          status: "failed",
          failure: {
            code: "condition-error",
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

export class Workflow {
  readonly #definitionKey: string;
  readonly #endIds: ReadonlySet<string>;
  readonly #net: PetriNet;
  readonly #steps: CompiledDefinition["steps"];
  readonly #loops: CompiledDefinition["loops"];
  readonly #states = new WeakMap<WorkflowInstance, State>();

  constructor(definition: WorkflowDefinition) {
    const compiled = compileDefinition(definition);
    this.#definitionKey = compiled.key;
    this.#endIds = compiled.endIds;
    this.#net = new PetriNet(compiled.net);
    this.#steps = compiled.steps;
    this.#loops = compiled.loops;
  }

  start(): WorkflowInstance {
    return this.#newInstance({
      progress: { status: "running" },
      reachedEnds: [],
      marking: this.#net.initialMarking([{ place: initialPlace, count: 1 }]),
      loopIterations: new Map(),
    });
  }

  advance(instance: WorkflowInstance, data: ProcessData = {}): WorkflowAdvance {
    const state = this.#states.get(instance);
    if (state === undefined)
      throw new TypeError("Instance belongs to a different workflow");
    if (state.progress.status !== "running") return { instance };

    const enabled = new Set(this.#net.enabledTransitions(state.marking));
    for (const step of this.#steps) {
      if (step.kind === "fire") {
        if (enabled.has(step.transitionId))
          return this.#fire(state, step.nodeId, step.transitionId);
        continue;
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
      if (execute && !Number.isSafeInteger(count + 1)) {
        return this.#fail(state, {
          code: "firing-rejected",
          nodeId: step.nodeId,
        });
      }
      const iterations = new Map(state.loopIterations);
      if (execute) {
        iterations.set(step.nodeId, count + 1);
        return this.#fire(
          state,
          step.nodeId,
          active ? step.iterationTransitionId : step.firstTransitionId,
          iterations,
        );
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
    return this.#fail(state, { code: "deadlock" });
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
  ): WorkflowAdvance {
    const result = this.#net.fire(state.marking, transitionId);
    if (result.status === "rejected")
      return this.#fail(state, { code: "firing-rejected", nodeId });
    const reachedEnds = this.#endIds.has(nodeId)
      ? [...state.reachedEnds, nodeId]
      : state.reachedEnds;
    const completed = reachedEnds.length > 0 && result.marking.size === 0;
    return {
      ...(countsAsExecution ? { executedNodeId: nodeId } : {}),
      instance: this.#newInstance({
        progress: { status: completed ? "completed" : "running" },
        reachedEnds,
        marking: result.marking,
        loopIterations,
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
        : marking.size > 0;
    if (!isConsistent)
      throw new TypeError(
        "Workflow snapshot progress does not match its state",
      );
    const rawIterations = value.loopIterations ?? {};
    if (!isRecord(rawIterations))
      throw new TypeError("Invalid activity loop snapshot");
    const loopIterations = new Map<string, number>();
    for (const [id, count] of Object.entries(rawIterations)) {
      const place = this.#loops.get(id);
      if (
        place === undefined ||
        marking.count(place) !== 1 ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 1
      ) {
        throw new TypeError("Activity loop state does not match its marking");
      }
      loopIterations.set(id, count);
    }
    for (const [id, place] of this.#loops) {
      if (marking.count(place) > 0 && !loopIterations.has(id)) {
        throw new TypeError("Activity loop iteration count is missing");
      }
    }
    return this.#newInstance({
      progress,
      marking,
      reachedEnds,
      loopIterations,
    });
  }

  #newInstance(state: State): WorkflowInstance {
    const immutable = {
      ...state,
      reachedEnds: Object.freeze([...state.reachedEnds]),
    };
    const instance = new WorkflowInstance(immutable, this.#definitionKey);
    this.#states.set(instance, immutable);
    return instance;
  }
}
