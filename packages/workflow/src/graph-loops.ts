import {
  isActivityKind,
  type SequenceFlow,
  WorkflowDefinitionError,
  type WorkflowNode,
} from "./definition.js";

interface ConnectedNode {
  readonly node: WorkflowNode;
  readonly incoming: readonly SequenceFlow[];
  readonly outgoing: readonly SequenceFlow[];
}

function isActivity(node: WorkflowNode): boolean {
  return (
    node.kind === "step" ||
    node.kind === "intermediateTimer" ||
    isActivityKind(node.kind)
  );
}

function backEdges(
  nodes: ReadonlyMap<string, ConnectedNode>,
  roots: Iterable<string>,
  excludeSteps: boolean,
): SequenceFlow[] {
  const back: SequenceFlow[] = [];
  const retired = new Set<string>();
  const active = new Set<string>();
  interface Frame {
    id: string;
    outgoing: Iterator<SequenceFlow>;
  }
  for (const root of roots) {
    const initial = nodes.get(root);
    if (
      !initial ||
      retired.has(root) ||
      (excludeSteps && isActivity(initial.node))
    )
      continue;
    const stack: Frame[] = [{ id: root, outgoing: initial.outgoing.values() }];
    active.add(root);
    while (stack.length > 0) {
      const frame = stack.at(-1);
      if (!frame) break;
      const edge = frame.outgoing.next();
      if (edge.done) {
        stack.pop();
        active.delete(frame.id);
        retired.add(frame.id);
        continue;
      }
      const flow = edge.value;
      if (active.has(flow.target)) {
        back.push(flow);
        continue;
      }
      const target = nodes.get(flow.target);
      if (
        !target ||
        retired.has(flow.target) ||
        (excludeSteps && isActivity(target.node))
      )
        continue;
      stack.push({ id: flow.target, outgoing: target.outgoing.values() });
      active.add(flow.target);
    }
  }
  return back;
}

export function validateGraphLoops(
  nodes: ReadonlyMap<string, ConnectedNode>,
  starts: ReadonlySet<string>,
): void {
  const edges = backEdges(nodes, starts, false);
  if (edges.length === 0) return;
  const withoutActivities = backEdges(nodes, nodes.keys(), true)[0];
  if (withoutActivities !== undefined) {
    throw new WorkflowDefinitionError(
      "invalid-loop",
      "Each graph loop traversal must contain an activity",
      withoutActivities.id,
    );
  }
  const regions = new Map<string, Set<string>>();
  for (const { source, target } of edges) {
    const region = regions.get(target) ?? new Set([target]);
    const visit = [source];
    for (let id = visit.pop(); id !== undefined; id = visit.pop()) {
      if (region.has(id)) continue;
      region.add(id);
      for (const inbound of nodes.get(id)?.incoming ?? [])
        visit.push(inbound.source);
    }
    regions.set(target, region);
  }
  for (const [header, region] of regions) {
    let entries = 0;
    let exits = 0;
    for (const id of region) {
      const member = nodes.get(id);
      if (!member) continue;
      for (const edge of member.incoming) {
        if (region.has(edge.source)) continue;
        if (edge.target !== header)
          throw new WorkflowDefinitionError(
            "invalid-loop",
            "A graph loop can only be entered at its header",
            edge.id,
          );
        entries++;
      }
      exits += member.outgoing.filter((edge) => {
        if (region.has(edge.target)) return false;
        const target = nodes.get(edge.target)?.node;
        return !(
          target?.kind === "boundaryTimer" &&
          target.interrupting === false &&
          target.attachedTo === id
        );
      }).length;
    }
    if (
      entries !== 1 ||
      exits !== 1 ||
      [...starts].some((start) => region.has(start))
    ) {
      throw new WorkflowDefinitionError(
        "invalid-loop",
        "A graph loop requires one entry and one regular exit",
        header,
      );
    }
    for (const [other, otherRegion] of regions) {
      if (other === header || !otherRegion.has(header)) continue;
      if ([...region].some((id) => !otherRegion.has(id))) {
        throw new WorkflowDefinitionError(
          "invalid-loop",
          "Graph loops must be properly nested",
          header,
        );
      }
    }
  }
}
