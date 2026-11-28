import type {
  BpmnExpression,
  BpmnFlow,
  BpmnModel,
  BpmnNode,
} from "@getriebe/bpmn";
import { PetriNet, type TransitionDefinition } from "@getriebe/petri";

export interface CheckStep {
  readonly elementId: string;
  readonly flowId?: string;
  readonly outcome?: "repeat" | "skip" | "no-route";
}

export interface Action {
  readonly step: CheckStep;
  readonly abstract: boolean;
  readonly endsPath: boolean;
}

export interface Program {
  readonly net: PetriNet;
  readonly places: readonly string[];
  readonly actions: ReadonlyMap<string, Action>;
}

export const initialPlace = "initial";
const flowPlace = (flow: BpmnFlow): string => `flow:${flow.id}`;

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

export function compile(model: BpmnModel): Program {
  const incoming = groupFlows(model.flows, "target");
  const outgoing = groupFlows(model.flows, "source");
  const places = [initialPlace, ...model.flows.map(flowPlace)];
  const timers = new Map(
    model.nodes.flatMap((node) =>
      node.kind === "boundaryTimer" ? [[node.attachedTo, node] as const] : [],
    ),
  );
  const actions = new Map<string, Action>();
  const transitions: TransitionDefinition[] = [];

  function compileNode(node: BpmnNode): void {
    const elementId = node.id;
    const flows = outgoing.get(elementId) ?? [];
    const inputs =
      node.kind === "start"
        ? [initialPlace]
        : (incoming.get(elementId) ?? []).map(flowPlace);
    const outputs = flows.map(flowPlace);
    const endsPath = node.kind === "end";
    function add(
      before: readonly string[],
      after: readonly string[],
      detail: Omit<CheckStep, "elementId"> = {},
      abstract = false,
      sourceElement = elementId,
    ): void {
      const id = `transition:${transitions.length}`;
      transitions.push({
        id,
        inputs: before.map((place) => ({ place })),
        outputs: after.map((place) => ({ place })),
      });
      actions.set(id, {
        step: { elementId: sourceElement, ...detail },
        abstract,
        endsPath,
      });
    }

    if (node.kind === "boundaryTimer") return;
    const timer = timers.get(elementId);
    if (timer !== undefined) {
      const waiting = `waiting:${elementId}`;
      places.push(waiting);
      add(inputs, [waiting]);
      add([waiting], outputs);
      const timeout = outgoing.get(timer.id)?.[0];
      if (timeout === undefined)
        throw new TypeError("Boundary Timer requires a timeout flow");
      add(
        [waiting],
        [flowPlace(timeout)],
        { flowId: timeout.id },
        true,
        timer.id,
      );
      return;
    }

    if (node.kind === "xor" && outputs.length > 1) {
      let earlierCouldMatch = false;
      for (const flow of flows) {
        if (flow.id === node.defaultFlowId) continue;
        const guard = literal(flow.condition);
        if (guard === false) continue;
        add(
          inputs,
          [flowPlace(flow)],
          { flowId: flow.id },
          earlierCouldMatch || guard === undefined,
        );
        if (guard === true) return;
        earlierCouldMatch = true;
      }
      const fallback = flows.find(({ id }) => id === node.defaultFlowId);
      if (fallback === undefined)
        add(inputs, [], { outcome: "no-route" }, earlierCouldMatch);
      else
        add(
          inputs,
          [flowPlace(fallback)],
          { flowId: fallback.id },
          earlierCouldMatch,
        );
      return;
    }
    if (node.kind === "xor" && inputs.length > 1) {
      for (const input of inputs) add([input], outputs);
      return;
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
      } else if (guard === true && node.loop.maximum === undefined) {
        add(inputs, inputs, { outcome: "repeat" });
      } else if (guard === undefined) {
        add(inputs, outputs, {}, true);
        if (node.loop.maximum === undefined)
          add(inputs, inputs, { outcome: "repeat" }, true);
        if (node.loop.testBefore)
          add(inputs, outputs, { outcome: "skip" }, true);
      } else {
        add(inputs, outputs);
      }
      return;
    }
    add(inputs, outputs);
  }

  for (const node of model.nodes) compileNode(node);
  return { net: new PetriNet({ places, transitions }), places, actions };
}
