import { type Marking, PetriNet } from "@getriebe/petri";
import {
  compileDefinition,
  initialPlace,
  type WorkflowDefinition,
} from "./definition.js";

export type {
  SequenceFlow,
  WorkflowDefinition,
  WorkflowDefinitionErrorCode,
  WorkflowNode,
} from "./definition.js";
export { WorkflowDefinitionError } from "./definition.js";

export type WorkflowFailure =
  | { readonly code: "deadlock" }
  | { readonly code: "firing-rejected"; readonly nodeId: string };

export type WorkflowStatus = "running" | "completed" | "failed";

type Progress =
  | { readonly status: "running" | "completed" }
  | { readonly status: "failed"; readonly failure: WorkflowFailure };

interface State {
  readonly progress: Progress;
  readonly reachedEnds: readonly string[];
  readonly marking: Marking;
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
        value.failure.code === "firing-rejected" &&
        typeof value.failure.nodeId === "string"
      ) {
        return {
          status: "failed",
          failure: { code: "firing-rejected", nodeId: value.failure.nodeId },
        };
      }
    }
  }
  throw new TypeError("Invalid workflow snapshot progress");
}

export class Workflow {
  readonly #definitionKey: string;
  readonly #endIds: ReadonlySet<string>;
  readonly #net: PetriNet;
  readonly #states = new WeakMap<WorkflowInstance, State>();

  constructor(definition: WorkflowDefinition) {
    const compiled = compileDefinition(definition);
    this.#definitionKey = compiled.key;
    this.#endIds = compiled.endIds;
    this.#net = new PetriNet(compiled.net);
  }

  start(): WorkflowInstance {
    return this.#newInstance({
      progress: { status: "running" },
      reachedEnds: [],
      marking: this.#net.initialMarking([{ place: initialPlace, count: 1 }]),
    });
  }

  advance(instance: WorkflowInstance): WorkflowAdvance {
    const state = this.#states.get(instance);
    if (state === undefined)
      throw new TypeError("Instance belongs to a different workflow");
    if (state.progress.status !== "running") return { instance };

    const id = this.#net.enabledTransitions(state.marking)[0];
    if (id === undefined) {
      return {
        instance: this.#newInstance({
          ...state,
          progress: { status: "failed", failure: { code: "deadlock" } },
        }),
      };
    }
    const result = this.#net.fire(state.marking, id);
    if (result.status === "rejected") {
      return {
        instance: this.#newInstance({
          ...state,
          progress: {
            status: "failed",
            failure: { code: "firing-rejected", nodeId: id },
          },
        }),
      };
    }
    const reachedEnds = this.#endIds.has(id)
      ? [...state.reachedEnds, id]
      : state.reachedEnds;
    const completed = reachedEnds.length > 0 && result.marking.size === 0;
    return {
      executedNodeId: id,
      instance: this.#newInstance({
        progress: { status: completed ? "completed" : "running" },
        reachedEnds,
        marking: result.marking,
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
        ? reachedEnds.length === 1 && marking.size === 0
        : reachedEnds.length === 0 && marking.size === 1;
    if (!isConsistent)
      throw new TypeError(
        "Workflow snapshot progress does not match its state",
      );
    return this.#newInstance({ progress, marking, reachedEnds });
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
