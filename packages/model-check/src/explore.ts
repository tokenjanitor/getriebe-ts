import type { Marking } from "@getriebe/petri";
import { type Action, initialPlace, type Program } from "./compile.js";

export interface BehaviorLimits {
  readonly maxStates: number;
  readonly maxTransitions: number;
  readonly maxLiveTokens: number;
}

export interface Edge {
  readonly action: Action;
  readonly target: State | undefined;
}

export interface State {
  readonly marking: Marking;
  readonly ended: boolean;
  readonly edges: Edge[];
  expanded: boolean;
}

export interface Search {
  readonly initial: State;
  readonly states: readonly State[];
  readonly transitions: number;
  readonly closed: boolean;
}

export function isCompleted(state: State): boolean {
  return state.ended && state.marking.size === 0;
}

export function explore(program: Program, limits: BehaviorLimits): Search {
  const { net, places, actions } = program;
  const initial: State = {
    marking: net.initialMarking([{ place: initialPlace, count: 1 }]),
    ended: false,
    edges: [],
    expanded: false,
  };
  const states = [initial];
  const key = (marking: Marking, ended: boolean): string =>
    `${ended ? 1 : 0}:${places.map((place) => marking.count(place)).join(",")}`;
  const byKey = new Map([[key(initial.marking, initial.ended), initial]]);
  let transitions = 0;
  let closed = program.domainComplete;

  function targetOf(marking: Marking, ended: boolean): State | undefined {
    const hash = key(marking, ended);
    const seen = byKey.get(hash);
    if (seen !== undefined) return seen;
    if (
      states.length >= limits.maxStates ||
      marking.size > limits.maxLiveTokens
    ) {
      closed = false;
      return undefined;
    }
    const state: State = { marking, ended, edges: [], expanded: false };
    states.push(state);
    byKey.set(hash, state);
    return state;
  }

  statesLoop: for (const state of states) {
    const enabled = net.enabledTransitions(state.marking);
    // A reached Error End Event resolves immediately. A Service Task fault
    // competes with service completion and other enabled work.
    const firstError = enabled.find((id) => {
      const action = actions.get(id);
      return (
        action?.abstract === false &&
        (action.step.outcome === "error-caught" ||
          action.step.outcome === "error-unhandled")
      );
    });
    for (const id of firstError === undefined ? enabled : [firstError]) {
      const action = actions.get(id);
      if (action === undefined) throw new Error("Missing analysis transition");
      if (action.emptyPlaces.some((place) => state.marking.count(place) !== 0))
        continue;
      if (transitions >= limits.maxTransitions) {
        closed = false;
        break statesLoop;
      }
      transitions += 1;
      let target: State | undefined;
      if (action.step.outcome !== "no-route") {
        const result = net.fire(state.marking, id);
        if (result.status === "fired")
          target = targetOf(
            action.clearPlaces.size === 0
              ? result.marking
              : net.clearPlaces(result.marking, action.clearPlaces),
            state.ended || action.endsPath,
          );
        else closed = false;
      }
      state.edges.push({ action, target });
    }
    state.expanded = true;
  }
  return { initial, states, transitions, closed };
}
