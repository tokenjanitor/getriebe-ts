import {
  type CompiledExpression,
  compileExpression,
} from "@getriebe/expressions";
import type { NetDefinition, TransitionDefinition } from "@getriebe/petri";
import type { ValueKind } from "@getriebe/process-values";
import { validateGraphLoops } from "./graph-loops.js";

export interface WorkflowExpression {
  readonly source: string;
  readonly language: string;
}

export interface ActivityLoop {
  readonly condition: WorkflowExpression;
  readonly testBefore: boolean;
  readonly maximum?: number;
}

export interface WorkflowNode {
  readonly id: string;
  readonly kind: "start" | "step" | "end" | "xor" | "and";
  readonly defaultFlowId?: string;
  readonly loop?: ActivityLoop;
}

export interface SequenceFlow {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly condition?: WorkflowExpression;
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly nodes: readonly WorkflowNode[];
  readonly flows: readonly SequenceFlow[];
  readonly fields?: Readonly<Record<string, ValueKind>>;
}

export type WorkflowDefinitionErrorCode =
  | "invalid-id"
  | "duplicate-id"
  | "unknown-node"
  | "unsupported-node"
  | "invalid-start"
  | "invalid-connections"
  | "invalid-condition"
  | "invalid-loop"
  | "disconnected";

export class WorkflowDefinitionError extends Error {
  readonly code: WorkflowDefinitionErrorCode;
  readonly elementId: string | undefined;

  constructor(
    code: WorkflowDefinitionErrorCode,
    message: string,
    elementId?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkflowDefinitionError";
    this.code = code;
    this.elementId = elementId;
  }
}

export const initialPlace = "start";

interface NodeConnections {
  readonly node: WorkflowNode;
  readonly incoming: SequenceFlow[];
  readonly outgoing: SequenceFlow[];
}

type Step =
  | {
      readonly kind: "fire";
      readonly nodeId: string;
      readonly transitionId: string;
    }
  | {
      readonly kind: "xor";
      readonly nodeId: string;
      readonly guardTransitionId: string;
      readonly cases: readonly {
        readonly transitionId: string;
        readonly condition: CompiledExpression;
      }[];
      readonly defaultTransitionId?: string;
    }
  | {
      readonly kind: "loop";
      readonly nodeId: string;
      readonly iterationTransitionId: string;
      readonly firstTransitionId: string;
      readonly firstExitId: string;
      readonly exitId: string;
      readonly condition: CompiledExpression;
      readonly testBefore: boolean;
      readonly maximum?: number;
    };

interface CompiledDefinition {
  readonly net: NetDefinition;
  readonly key: string;
  readonly endIds: ReadonlySet<string>;
  readonly loops: ReadonlyMap<string, string>;
  readonly steps: readonly Step[];
}

function validateId(id: string): void {
  if (typeof id !== "string" || id.length === 0) {
    throw new WorkflowDefinitionError(
      "invalid-id",
      "Workflow and element IDs must be nonempty strings",
      id,
    );
  }
}

const flowPlace = (flow: SequenceFlow): string => `flow:${flow.id}`;
const loopPlace = (nodeId: string): string => `loop:${nodeId}`;

export function compileDefinition(
  definition: WorkflowDefinition,
): CompiledDefinition {
  validateId(definition.id);
  const nodes = new Map<string, NodeConnections>();
  const endIds = new Set<string>();
  let startId: string | undefined;
  for (const node of definition.nodes) {
    const { id, kind, loop } = node;
    validateId(id);
    if (nodes.has(id))
      throw new WorkflowDefinitionError(
        "duplicate-id",
        `Duplicate node ID ${id}`,
        id,
      );
    if (
      kind !== "start" &&
      kind !== "step" &&
      kind !== "end" &&
      kind !== "xor" &&
      kind !== "and"
    ) {
      throw new WorkflowDefinitionError(
        "unsupported-node",
        `Unsupported node kind ${kind}`,
        id,
      );
    }
    if (node.defaultFlowId !== undefined && kind !== "xor") {
      throw new WorkflowDefinitionError(
        "invalid-condition",
        "Only an XOR split can have a default flow",
        id,
      );
    }
    if (
      loop !== undefined &&
      (kind !== "step" ||
        typeof loop.testBefore !== "boolean" ||
        (loop.maximum !== undefined &&
          (!Number.isSafeInteger(loop.maximum) || loop.maximum <= 0)))
    ) {
      throw new WorkflowDefinitionError(
        "invalid-loop",
        "An activity loop requires a positive optional maximum",
        id,
      );
    }
    if (kind === "start") {
      if (startId !== undefined)
        throw new WorkflowDefinitionError(
          "invalid-start",
          "A workflow requires exactly one start node",
          id,
        );
      startId = id;
    }
    if (kind === "end") endIds.add(id);
    nodes.set(id, { node, incoming: [], outgoing: [] });
  }
  if (startId === undefined)
    throw new WorkflowDefinitionError(
      "invalid-start",
      "A workflow requires exactly one start node",
    );

  const flows = new Map<string, SequenceFlow>();
  const destinations = new Map<string, Set<string>>();
  for (const flow of definition.flows) {
    const { id, source, target } = flow;
    validateId(id);
    if (nodes.has(id) || flows.has(id))
      throw new WorkflowDefinitionError(
        "duplicate-id",
        `Duplicate element ID ${id}`,
        id,
      );
    const origin = nodes.get(source);
    const destination = nodes.get(target);
    if (!origin || !destination)
      throw new WorkflowDefinitionError(
        "unknown-node",
        `Sequence flow ${id} refers to an unknown node`,
        id,
      );
    const existing = destinations.get(source) ?? new Set<string>();
    if (existing.has(target))
      throw new WorkflowDefinitionError(
        "invalid-connections",
        "Duplicate edges between these nodes",
        id,
      );
    existing.add(target);
    destinations.set(source, existing);
    flows.set(id, flow);
    origin.outgoing.push(flow);
    destination.incoming.push(flow);
  }

  for (const { node, incoming, outgoing } of nodes.values()) {
    const expectedIn = node.kind === "start" ? 0 : 1;
    const expectedOut = node.kind === "end" ? 0 : 1;
    const gateway = node.kind === "xor" || node.kind === "and";
    if (
      gateway
        ? incoming.length === 0 ||
          outgoing.length === 0 ||
          (incoming.length > 1 && outgoing.length > 1)
        : incoming.length !== expectedIn || outgoing.length !== expectedOut
    ) {
      throw new WorkflowDefinitionError(
        "invalid-connections",
        "Invalid incoming or outgoing sequence flow count",
        node.id,
      );
    }
    const xorSplit = node.kind === "xor" && outgoing.length > 1;
    if (
      node.defaultFlowId !== undefined &&
      (!xorSplit || !outgoing.some((flow) => flow.id === node.defaultFlowId))
    ) {
      throw new WorkflowDefinitionError(
        "invalid-condition",
        "Default flow must leave its XOR split",
        node.id,
      );
    }
    for (const flow of outgoing) {
      const requiresCondition = xorSplit && flow.id !== node.defaultFlowId;
      if ((flow.condition !== undefined) !== requiresCondition) {
        throw new WorkflowDefinitionError(
          "invalid-condition",
          requiresCondition
            ? "Each non-default XOR branch requires a condition"
            : "This flow cannot have a condition",
          flow.id,
        );
      }
    }
  }

  const visited = new Set<string>();
  const next = [startId];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (visited.has(id)) continue;
    visited.add(id);
    for (const flow of nodes.get(id)?.outgoing ?? []) next.push(flow.target);
  }
  if (visited.size !== nodes.size) {
    throw new WorkflowDefinitionError(
      "disconnected",
      "Every node must be reachable from the start",
      [...nodes.keys()].find((id) => !visited.has(id)),
    );
  }

  validateGraphLoops(nodes, startId);

  const transitions: TransitionDefinition[] = [];
  const steps: Step[] = [];
  const loops = new Map<string, string>();
  function addTransition(
    inputs: readonly string[],
    outputs: readonly string[],
  ): string {
    const id = `transition:${transitions.length}`;
    transitions.push({
      id,
      inputs: inputs.map((place) => ({ place })),
      outputs: outputs.map((place) => ({ place })),
    });
    return id;
  }
  function condition(
    expression: WorkflowExpression,
    id: string,
  ): CompiledExpression {
    try {
      return compileExpression({
        ...expression,
        fields: definition.fields ?? {},
        expectedKind: "boolean",
      });
    } catch (cause) {
      throw new WorkflowDefinitionError(
        "invalid-condition",
        cause instanceof Error ? cause.message : "Invalid condition",
        id,
        { cause },
      );
    }
  }

  for (const { node, incoming, outgoing } of nodes.values()) {
    const nodeId = node.id;
    const inputs =
      node.kind === "start" ? [initialPlace] : incoming.map(flowPlace);
    const outputs = outgoing.map(flowPlace);
    if (node.kind === "xor" && outgoing.length > 1) {
      const cases: { transitionId: string; condition: CompiledExpression }[] =
        [];
      let defaultTransitionId: string | undefined;
      let guardTransitionId: string | undefined;
      for (const flow of outgoing) {
        const transitionId = addTransition(inputs, [flowPlace(flow)]);
        guardTransitionId ??= transitionId;
        if (flow.condition !== undefined)
          cases.push({
            transitionId,
            condition: condition(flow.condition, flow.id),
          });
        else defaultTransitionId = transitionId;
      }
      if (guardTransitionId === undefined)
        throw new Error("XOR split has no transitions");
      steps.push({
        kind: "xor",
        nodeId,
        guardTransitionId,
        cases,
        ...(defaultTransitionId === undefined ? {} : { defaultTransitionId }),
      });
    } else if (node.kind === "xor" && incoming.length > 1) {
      for (const input of inputs)
        steps.push({
          kind: "fire",
          nodeId,
          transitionId: addTransition([input], outputs),
        });
    } else if (node.loop !== undefined) {
      const place = loopPlace(nodeId);
      loops.set(nodeId, place);
      steps.push({
        kind: "loop",
        nodeId,
        firstTransitionId: addTransition(inputs, [place]),
        firstExitId: addTransition(inputs, outputs),
        iterationTransitionId: addTransition([place], [place]),
        exitId: addTransition([place], outputs),
        condition: condition(node.loop.condition, nodeId),
        testBefore: node.loop.testBefore,
        ...(node.loop.maximum === undefined
          ? {}
          : { maximum: node.loop.maximum }),
      });
    } else {
      steps.push({
        kind: "fire",
        nodeId,
        transitionId: addTransition(inputs, outputs),
      });
    }
  }
  return {
    key: JSON.stringify({
      id: definition.id,
      nodes: definition.nodes,
      flows: definition.flows,
      fields: definition.fields,
    }),
    endIds,
    loops,
    steps,
    net: {
      places: [
        initialPlace,
        ...Array.from(flows.values(), flowPlace),
        ...loops.values(),
      ],
      transitions,
    },
  };
}
