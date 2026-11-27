import type { NetDefinition } from "@getriebe/petri";

export interface WorkflowNode {
  readonly id: string;
  readonly kind: "start" | "step" | "end";
}

export interface SequenceFlow {
  readonly id: string;
  readonly source: string;
  readonly target: string;
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly nodes: readonly WorkflowNode[];
  readonly flows: readonly SequenceFlow[];
}

export type WorkflowDefinitionErrorCode =
  | "invalid-id"
  | "duplicate-id"
  | "unknown-node"
  | "unsupported-node"
  | "invalid-start"
  | "invalid-connections"
  | "disconnected";

export class WorkflowDefinitionError extends Error {
  readonly code: WorkflowDefinitionErrorCode;
  readonly elementId: string | undefined;

  constructor(
    code: WorkflowDefinitionErrorCode,
    message: string,
    elementId?: string,
  ) {
    super(message);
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

interface CompiledDefinition {
  readonly net: NetDefinition;
  readonly key: string;
  readonly endIds: ReadonlySet<string>;
}

function validateId(id: string): void {
  if (typeof id !== "string" || id.length === 0) {
    throw new WorkflowDefinitionError(
      "invalid-id",
      "Workflow and element IDs must be nonempty strings",
    );
  }
}

function flowPlace(flow: SequenceFlow): string {
  return `flow:${flow.id}`;
}

export function compileDefinition(
  definition: WorkflowDefinition,
): CompiledDefinition {
  validateId(definition.id);
  const nodes = new Map<string, NodeConnections>();
  const endIds = new Set<string>();
  let startId: string | undefined;
  for (const { id, kind } of definition.nodes) {
    validateId(id);
    if (nodes.has(id)) {
      throw new WorkflowDefinitionError(
        "duplicate-id",
        `Duplicate node ID ${id}`,
        id,
      );
    }
    if (kind !== "start" && kind !== "step" && kind !== "end") {
      throw new WorkflowDefinitionError(
        "unsupported-node",
        `Unsupported node kind ${kind}`,
        id,
      );
    }
    if (kind === "start") {
      if (startId !== undefined) {
        throw new WorkflowDefinitionError(
          "invalid-start",
          "A workflow requires exactly one start node",
          id,
        );
      }
      startId = id;
    }
    if (kind === "end") endIds.add(id);
    nodes.set(id, { node: { id, kind }, incoming: [], outgoing: [] });
  }
  if (startId === undefined) {
    throw new WorkflowDefinitionError(
      "invalid-start",
      "A workflow requires exactly one start node",
    );
  }

  const flows = new Map<string, SequenceFlow>();
  for (const { id, source, target } of definition.flows) {
    validateId(id);
    if (flows.has(id)) {
      throw new WorkflowDefinitionError(
        "duplicate-id",
        `Duplicate sequence flow ID ${id}`,
        id,
      );
    }
    const origin = nodes.get(source);
    const destination = nodes.get(target);
    if (origin === undefined || destination === undefined) {
      throw new WorkflowDefinitionError(
        "unknown-node",
        `Sequence flow ${id} refers to an unknown node`,
        id,
      );
    }
    const flow = { id, source, target };
    flows.set(id, flow);
    origin.outgoing.push(flow);
    destination.incoming.push(flow);
  }

  for (const { node, incoming, outgoing } of nodes.values()) {
    const expectedIn = node.kind === "start" ? 0 : 1;
    const expectedOut = node.kind === "end" ? 0 : 1;
    if (incoming.length !== expectedIn || outgoing.length !== expectedOut) {
      throw new WorkflowDefinitionError(
        "invalid-connections",
        `Node ${node.id} requires ${expectedIn} incoming and ${expectedOut} outgoing sequence flows`,
        node.id,
      );
    }
  }
  const visited = new Set<string>();
  let current = nodes.get(startId);
  while (current !== undefined && !visited.has(current.node.id)) {
    visited.add(current.node.id);
    const next: SequenceFlow | undefined = current.outgoing[0];
    current = next === undefined ? undefined : nodes.get(next.target);
  }
  if (current !== undefined || visited.size !== nodes.size) {
    const disconnected = Array.from(nodes.keys()).find(
      (id) => !visited.has(id),
    );
    throw new WorkflowDefinitionError(
      "disconnected",
      "All nodes must form one sequence from start to end",
      disconnected,
    );
  }

  return {
    key: JSON.stringify({
      id: definition.id,
      nodes: Array.from(nodes.values(), ({ node }) => node),
      flows: Array.from(flows.values()),
    }),
    endIds,
    net: {
      places: [initialPlace, ...Array.from(flows.values(), flowPlace)],
      transitions: Array.from(
        nodes.values(),
        ({ node, incoming, outgoing }) => ({
          id: node.id,
          inputs:
            node.kind === "start"
              ? [{ place: initialPlace }]
              : incoming.map((flow) => ({ place: flowPlace(flow) })),
          outputs: outgoing.map((flow) => ({ place: flowPlace(flow) })),
        }),
      ),
    },
  };
}
