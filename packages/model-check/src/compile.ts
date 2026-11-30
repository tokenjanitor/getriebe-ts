import type {
  BpmnExpression,
  BpmnFlow,
  BpmnModel,
  BpmnNode,
  BpmnScope,
} from "@getriebe/bpmn";
import { type Arc, PetriNet, type TransitionDefinition } from "@getriebe/petri";

export interface CheckStep {
  readonly elementId: string;
  readonly scopeId?: string;
  readonly modelVersionId?: string;
  readonly scopeVersionId?: string;
  readonly flowId?: string;
  readonly outcome?:
    | "repeat"
    | "skip"
    | "no-route"
    | "round-opened"
    | "round-published"
    | "scope-entered"
    | "scope-completed"
    | "error-caught"
    | "error-unhandled";
  readonly errorCode?: string;
  readonly handlerElementId?: string;
  readonly handlerVersionId?: string;
  readonly reviewCount?: number;
  readonly approvals?: number;
}

export interface Action {
  readonly step: CheckStep;
  readonly abstract: boolean;
  readonly endsPath: boolean;
  readonly emptyPlaces: readonly string[];
  readonly clearPlaces: ReadonlySet<string>;
}

export interface Program {
  readonly net: PetriNet;
  readonly places: readonly string[];
  readonly actions: ReadonlyMap<string, Action>;
  readonly domainComplete: boolean;
  readonly scopePlaces: ReadonlyMap<
    string,
    { readonly scopeId: string; readonly depth: number }
  >;
  readonly nodeScopes: ReadonlyMap<string, string>;
}

export const initialPlace = "initial";
const flowPlace = (flow: BpmnFlow): string => `flow:${flow.id}`;
export const maxReviewItems = 32;

function literal(expression: BpmnExpression | undefined): boolean | undefined {
  const source = expression?.source.trim();
  if (source === "true") return true;
  if (source === "false") return false;
  return undefined;
}

function groupFlows(
  flows: readonly BpmnFlow[],
  key: "source" | "target",
): Map<string, BpmnFlow[]> {
  const byNode = new Map<string, BpmnFlow[]>();
  for (const flow of flows) {
    const group = byNode.get(flow[key]);
    if (group === undefined) byNode.set(flow[key], [flow]);
    else group.push(flow);
  }
  return byNode;
}

function readsAllOf(
  expression: BpmnExpression | undefined,
  field: string,
): boolean {
  const match = /^\s*all\s*\(\s*(.*?)\s*\)\s*$/u.exec(expression?.source ?? "");
  return match?.[1] === field;
}

export function compile(model: BpmnModel, liveTokenLimit: number): Program {
  const places: string[] = [];
  const actions = new Map<string, Action>();
  const transitions: TransitionDefinition[] = [];
  const scopePlaces = new Map<string, { scopeId: string; depth: number }>();
  const nodeScopes = new Map<string, string>();
  const domainComplete = compileScope(
    model,
    { places, actions, transitions, liveTokenLimit, scopePlaces, nodeScopes },
    initialPlace,
  );
  return {
    net: new PetriNet({ places, transitions }),
    places,
    actions,
    domainComplete,
    scopePlaces,
    nodeScopes,
  };
}

interface ErrorHandler {
  readonly eventId: string;
  readonly waiting: string;
  readonly flow: BpmnFlow;
  readonly clearPlaces: ReadonlySet<string>;
}

interface Compilation {
  readonly places: string[];
  readonly actions: Map<string, Action>;
  readonly transitions: TransitionDefinition[];
  readonly liveTokenLimit: number;
  readonly scopePlaces: Map<string, { scopeId: string; depth: number }>;
  readonly nodeScopes: Map<string, string>;
}

function compileScope(
  scope: BpmnScope,
  compilation: Compilation,
  entry: string,
  scopeId?: string,
  depth = 0,
  ownerExit?: { readonly waiting: string; readonly outputs: readonly string[] },
  errorHandlers: ReadonlyMap<string, ErrorHandler> = new Map(),
  rootPlaces?: ReadonlySet<string>,
): boolean {
  const { places, actions, transitions, liveTokenLimit } = compilation;
  const firstScopePlace = places.length;
  const scopePlacesToClear = new Set<string>();
  const allPlaces = rootPlaces ?? scopePlacesToClear;
  let domainComplete = true;
  const incoming = groupFlows(scope.flows, "target");
  const outgoing = groupFlows(scope.flows, "source");
  places.push(entry, ...scope.flows.map(flowPlace));
  const timers = new Map(
    scope.nodes.flatMap((node) =>
      node.kind === "boundaryTimer" ? [[node.attachedTo, node] as const] : [],
    ),
  );
  const directDecisions = new Map<
    string,
    { field: string; accepted: string; denied: string }
  >();
  for (const node of scope.nodes) {
    if (node.kind !== "userTask" || node.multiInstance === undefined) continue;
    const continuation = outgoing.get(node.id)?.[0];
    if (continuation === undefined) continue;
    const gateway = scope.nodes.find(({ id }) => id === continuation.target);
    const field = node.multiInstance.outputCollection.target;
    if (
      gateway?.kind !== "xor" ||
      incoming.get(gateway.id)?.length !== 1 ||
      !outgoing
        .get(gateway.id)
        ?.some(({ condition }) => readsAllOf(condition, field))
    )
      continue;
    const accepted = `accepted:${node.id}`;
    const denied = `denied:${node.id}`;
    places.push(accepted, denied);
    directDecisions.set(gateway.id, { field, accepted, denied });
  }

  function compileNode(node: BpmnNode): void {
    const elementId = node.id;
    if (scopeId !== undefined) compilation.nodeScopes.set(elementId, scopeId);
    const flows = outgoing.get(elementId) ?? [];
    const inputs =
      node.kind === "start" || node.kind === "messageStart"
        ? [entry]
        : (incoming.get(elementId) ?? []).map(flowPlace);
    const outputs = flows.map(flowPlace);
    const endsPath = node.kind === "end" && scopeId === undefined;
    function add(
      before: readonly (string | Arc)[],
      after: readonly (string | Arc)[],
      detail: Omit<CheckStep, "elementId"> = {},
      abstract = false,
      sourceElement = elementId,
      emptyPlaces: readonly string[] = [],
      clearPlaces: ReadonlySet<string> = new Set(),
    ): void {
      const id = `transition:${transitions.length}`;
      transitions.push({
        id,
        inputs: before.map((arc) =>
          typeof arc === "string" ? { place: arc } : arc,
        ),
        outputs: after.map((arc) =>
          typeof arc === "string" ? { place: arc } : arc,
        ),
      });
      actions.set(id, {
        step: {
          elementId: sourceElement,
          ...(scopeId === undefined ? {} : { scopeId }),
          ...detail,
        },
        abstract,
        endsPath: endsPath || detail.outcome === "error-unhandled",
        emptyPlaces,
        clearPlaces,
      });
    }

    if (node.kind === "boundaryTimer" || node.kind === "boundaryError") return;
    function addError(
      before: readonly string[],
      errorCode: string,
      abstract: boolean,
      direct?: BpmnNode & { readonly kind: "boundaryError" },
    ) {
      if (direct !== undefined) {
        const flow = outgoing.get(direct.id)?.[0];
        if (flow === undefined)
          throw new TypeError("Error Boundary Event requires an outgoing flow");
        add(
          before,
          [flowPlace(flow)],
          {
            outcome: "error-caught",
            errorCode,
            handlerElementId: direct.id,
            flowId: flow.id,
          },
          abstract,
        );
        return;
      }

      const handler = errorHandlers.get(errorCode);
      if (handler === undefined)
        add(
          before,
          [],
          {
            outcome: "error-unhandled",
            errorCode,
          },
          abstract,
          elementId,
          [],
          allPlaces,
        );
      else
        add(
          [...before, handler.waiting],
          [flowPlace(handler.flow)],
          {
            outcome: "error-caught",
            errorCode,
            handlerElementId: handler.eventId,
            flowId: handler.flow.id,
          },
          abstract,
          elementId,
          [],
          handler.clearPlaces,
        );
    }

    if (node.kind === "errorEnd") {
      addError(inputs, node.errorCode, false);
      return;
    }
    if (node.kind === "terminateEnd") {
      if (ownerExit === undefined)
        throw new TypeError("Terminate End Event requires a scope");
      add(
        [...inputs, ownerExit.waiting],
        ownerExit.outputs,
        {},
        false,
        elementId,
        [],
        scopePlacesToClear,
      );
      return;
    }
    if (node.kind === "intermediateTimer") {
      const waiting = `waiting:${elementId}`;
      places.push(waiting);
      add(inputs, [waiting]);
      add([waiting], outputs, {}, true);
      return;
    }
    if (node.kind === "subProcess") {
      const waiting = `scope:${node.id}`;
      const childEntry = `scope-start:${node.id}`;
      places.push(waiting);
      compilation.scopePlaces.set(waiting, {
        scopeId: elementId,
        depth: depth + 1,
      });
      add(
        inputs,
        [waiting, childEntry],
        { outcome: "scope-entered" },
        false,
        elementId,
        [waiting],
      );
      const firstChildPlace = places.length;
      const interruptedPlaces = new Set<string>();
      const handlers = new Map(errorHandlers);
      for (const event of scope.nodes) {
        if (event.kind !== "boundaryError" || event.attachedTo !== node.id)
          continue;
        const flow = outgoing.get(event.id)?.[0];
        if (flow === undefined)
          throw new TypeError("Error Boundary Event requires an outgoing flow");
        handlers.set(event.errorCode, {
          eventId: event.id,
          waiting,
          flow,
          clearPlaces: interruptedPlaces,
        });
      }
      domainComplete =
        compileScope(
          node.scope,
          compilation,
          childEntry,
          node.id,
          depth + 1,
          {
            waiting,
            outputs,
          },
          handlers,
          allPlaces,
        ) && domainComplete;
      const childPlaces = places.slice(firstChildPlace);
      for (const place of childPlaces) interruptedPlaces.add(place);
      const timer = timers.get(node.id);
      if (timer !== undefined) {
        const timeout = outgoing.get(timer.id)?.[0];
        if (timeout === undefined)
          throw new TypeError("Boundary Timer requires a timeout flow");
        add(
          [waiting],
          [flowPlace(timeout)],
          { flowId: timeout.id },
          true,
          timer.id,
          [],
          new Set(childPlaces),
        );
      }
      add(
        [waiting],
        outputs,
        { outcome: "scope-completed" },
        false,
        elementId,
        childPlaces,
      );
      return;
    }
    if (node.kind === "userTask" && node.multiInstance !== undefined) {
      const { roleByItem, sequential } = node.multiInstance;
      const itemLimit =
        roleByItem === undefined ? Infinity : Object.keys(roleByItem).length;
      const largest = Math.min(itemLimit, liveTokenLimit, maxReviewItems);
      domainComplete &&= largest === itemLimit;
      const continuation = flows[0];
      const decision =
        continuation === undefined
          ? undefined
          : directDecisions.get(continuation.target);
      for (let count = 1; count <= largest; count++) {
        const waiting = `review:${node.id}:${count}:waiting`;
        const approve = `review:${node.id}:${count}:approve`;
        const reject = `review:${node.id}:${count}:reject`;
        places.push(waiting, approve, reject);
        add(
          inputs,
          [{ place: waiting, weight: sequential ? 1 : count }],
          { outcome: "round-opened", reviewCount: count },
          true,
        );
        if (sequential) {
          let current = waiting;
          for (let index = 1; index < count; index += 1) {
            const next = `${waiting}:${index}`;
            places.push(next);
            add([current], [approve, next], {}, true);
            add([current], [reject, next], {}, true);
            current = next;
          }
          add([current], [approve], {}, true);
          add([current], [reject], {}, true);
        } else {
          add([waiting], [approve], {}, true);
          add([waiting], [reject], {}, true);
        }
        for (let approvals = 0; approvals <= count; approvals++) {
          const votes: Arc[] = [];
          if (approvals > 0) votes.push({ place: approve, weight: approvals });
          if (approvals < count)
            votes.push({ place: reject, weight: count - approvals });
          add(
            votes,
            decision === undefined
              ? outputs
              : [approvals === count ? decision.accepted : decision.denied],
            { outcome: "round-published", reviewCount: count, approvals },
          );
        }
      }
      return;
    }
    const timer = timers.get(elementId);
    if (timer !== undefined) {
      const waiting = `waiting:${elementId}`;
      places.push(waiting);
      add(inputs, [waiting]);
      add([waiting], outputs);
      const timeout = outgoing.get(timer.id)?.[0];
      if (timeout === undefined)
        throw new TypeError("Boundary Timer requires a timeout flow");
      const timeoutOutputs = [flowPlace(timeout)];
      if (timer.interrupting === false) {
        const reminded = `reminded:${elementId}`;
        places.push(reminded);
        timeoutOutputs.push(reminded);
        add([reminded], outputs);
      }
      add([waiting], timeoutOutputs, { flowId: timeout.id }, true, timer.id);
      return;
    }

    function compileChoice(
      before: readonly string[],
      aggregate?: { field: string; passed: boolean },
    ) {
      if (node.kind !== "xor") throw new TypeError("Expected an XOR choice");
      let earlierCouldMatch = false;
      for (const flow of flows) {
        if (flow.id === node.defaultFlowId) continue;
        const guard =
          aggregate && readsAllOf(flow.condition, aggregate.field)
            ? aggregate.passed
            : literal(flow.condition);
        if (guard === false) continue;
        add(
          before,
          [flowPlace(flow)],
          { flowId: flow.id },
          earlierCouldMatch || guard === undefined,
        );
        if (guard === true) return;
        earlierCouldMatch = true;
      }
      const fallback = flows.find(({ id }) => id === node.defaultFlowId);
      if (fallback === undefined)
        add(before, [], { outcome: "no-route" }, earlierCouldMatch);
      else
        add(
          before,
          [flowPlace(fallback)],
          { flowId: fallback.id },
          earlierCouldMatch,
        );
    }
    if (node.kind === "eventBasedGateway") {
      for (const flow of flows)
        add(inputs, [flowPlace(flow)], { flowId: flow.id });
      return;
    }
    if (node.kind === "xor" && outputs.length > 1) {
      const decision = directDecisions.get(elementId);
      if (decision === undefined) compileChoice(inputs);
      else {
        compileChoice([decision.accepted], {
          field: decision.field,
          passed: true,
        });
        compileChoice([decision.denied], {
          field: decision.field,
          passed: false,
        });
      }
      return;
    }
    if (node.kind === "xor" && inputs.length > 1) {
      for (const input of inputs) add([input], outputs);
      return;
    }
    function serviceWork(before: readonly string[]): readonly string[] {
      if (node.kind !== "serviceTask" || !node.operation?.errorCodes.length)
        return before;
      const waiting = `service:${elementId}:waiting`;
      places.push(waiting);
      add(before, [waiting]);
      const direct = new Map(
        scope.nodes.flatMap((event) =>
          event.kind === "boundaryError" && event.attachedTo === elementId
            ? [[event.errorCode, event] as const]
            : [],
        ),
      );
      for (const code of node.operation.errorCodes)
        addError([waiting], code, true, direct.get(code));
      return [waiting];
    }

    if (
      (node.kind === "userTask" || node.kind === "serviceTask") &&
      node.loop !== undefined
    ) {
      const guard = literal(node.loop.condition);
      if (
        node.loop.maximum === 0 ||
        (node.loop.testBefore && guard === false)
      ) {
        add(inputs, outputs, { outcome: "skip" });
        return;
      }
      const work = serviceWork(inputs);
      if (guard === true && node.loop.maximum === undefined) {
        add(work, inputs, { outcome: "repeat" });
      } else if (guard === undefined) {
        add(work, outputs, {}, true);
        if (node.loop.maximum === undefined)
          add(work, inputs, { outcome: "repeat" }, true);
        if (node.loop.testBefore)
          add(inputs, outputs, { outcome: "skip" }, true);
      } else {
        add(work, outputs);
      }
      return;
    }
    add(serviceWork(inputs), outputs);
  }

  for (const node of scope.nodes) compileNode(node);
  for (const place of places.slice(firstScopePlace))
    scopePlacesToClear.add(place);
  return domainComplete;
}
