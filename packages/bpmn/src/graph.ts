import { compileExpression } from "@getriebe/expressions";
import type {
  BpmnExpression,
  BpmnFlow,
  BpmnModel,
  BpmnNode,
  BpmnParallelMultiInstance,
} from "./model.js";

type Issue = (code: string, message: string, elementId?: string) => void;
type Edge = Pick<BpmnFlow, "id" | "source" | "target">;
type VertexKind = BpmnNode["kind"] | "loop" | "boundary";
type CheckParallelBranches = (regions: readonly ReadonlySet<string>[]) => void;

interface Graph {
  readonly incoming: ReadonlyMap<string, readonly Edge[]>;
  readonly outgoing: ReadonlyMap<string, readonly Edge[]>;
}

interface Loop {
  readonly header: string;
  readonly body: ReadonlySet<string>;
  readonly backEdges: readonly Edge[];
  readonly exit: Edge;
}

const MAX_VERTICES = 512;

function connect(edges: readonly Edge[]): Graph {
  const incoming = new Map<string, Edge[]>();
  const outgoing = new Map<string, Edge[]>();
  for (const edge of edges) {
    const ins = incoming.get(edge.target) ?? [];
    ins.push(edge);
    incoming.set(edge.target, ins);
    const outs = outgoing.get(edge.source) ?? [];
    outs.push(edge);
    outgoing.set(edge.source, outs);
  }
  return { incoming, outgoing };
}

function walk(
  root: string,
  adjacent: (id: string) => Iterable<string>,
  stop?: string,
): Set<string> {
  const seen = new Set<string>();
  const stack = [root];
  while (stack.length !== 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id) || id === stop) continue;
    seen.add(id);
    for (const next of adjacent(id)) if (!seen.has(next)) stack.push(next);
  }
  return seen;
}

function dominates(
  start: string,
  ids: ReadonlySet<string>,
  graph: Graph,
): ReadonlyMap<string, ReadonlySet<string>> {
  const dominators = new Map<string, ReadonlySet<string>>();
  for (const id of ids)
    dominators.set(id, id === start ? new Set([start]) : ids);
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of ids) {
      if (id === start) continue;
      const predecessors = graph.incoming.get(id) ?? [];
      const old = dominators.get(id) ?? ids;
      // The initial sets only shrink. A predecessor can eliminate an existing candidate.
      const next = new Set<string>([id]);
      for (const candidate of old) {
        if (
          predecessors.every(({ source }) =>
            dominators.get(source)?.has(candidate),
          )
        )
          next.add(candidate);
      }
      if (next.size < old.size) {
        dominators.set(id, next);
        changed = true;
      }
    }
  }
  return dominators;
}

function subset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return [...a].every((id) => b.has(id));
}

function findLoops(
  start: string,
  ids: ReadonlySet<string>,
  edges: readonly Edge[],
  graph: Graph,
  vertices: ReadonlyMap<string, VertexKind>,
  issue: Issue,
  reminderAttachments: ReadonlySet<string>,
): Loop[] {
  const dominators = dominates(start, ids, graph);
  const backs = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (!dominators.get(edge.source)?.has(edge.target)) continue;
    const found = backs.get(edge.target) ?? [];
    found.push(edge);
    backs.set(edge.target, found);
  }

  const loops: Loop[] = [];
  for (const [header, backEdges] of backs) {
    const body = new Set([header]);
    for (const back of backEdges) {
      for (const member of walk(
        back.source,
        (id) => (graph.incoming.get(id) ?? []).map((edge) => edge.source),
        header,
      ))
        body.add(member);
    }
    const entries = edges.filter(
      ({ source, target }) => !body.has(source) && body.has(target),
    );
    const exits = edges.filter(
      ({ id, source, target }) =>
        body.has(source) && !body.has(target) && !reminderAttachments.has(id),
    );
    const [entry] = entries;
    const [exit] = exits;
    if (
      entries.length !== 1 ||
      entry?.target !== header ||
      exits.length !== 1 ||
      !exit ||
      [...body].some((id) =>
        ["end", "terminateEnd", "errorEnd"].includes(vertices.get(id) ?? ""),
      )
    ) {
      issue(
        "unsupported-loop-structure",
        "A graph loop needs one entry to its header, one exit and no End Events in its body",
        header,
      );
      continue;
    }

    // A crossing back edge owns part, but not all, of a previously identified body.
    if (
      loops.some(
        (other) =>
          [...body].some((id) => other.body.has(id)) &&
          !(body.size < other.body.size && subset(body, other.body)) &&
          !(other.body.size < body.size && subset(other.body, body)),
      )
    ) {
      issue("crossing-loops", "Graph loops must be disjoint or nested", header);
      continue;
    }
    loops.push({ header, body, backEdges, exit });
  }
  return loops;
}

function topologicalOrder(
  ids: Iterable<string>,
  graph: Graph,
): string[] | undefined {
  const all = [...ids];
  const order: string[] = [];
  const pending = new Map<string, number>();
  for (const id of all) {
    const degree = (graph.incoming.get(id) ?? []).length;
    pending.set(id, degree);
    if (degree === 0) order.push(id);
  }
  for (let index = 0; index < order.length; index++) {
    const id = order[index];
    if (id === undefined) break;
    for (const { target } of graph.outgoing.get(id) ?? []) {
      const degree = (pending.get(target) ?? 0) - 1;
      pending.set(target, degree);
      if (degree === 0) order.push(target);
    }
  }
  return order.length === all.length ? order : undefined;
}

function checkRegions(
  vertices: ReadonlyMap<string, VertexKind>,
  edges: readonly Edge[],
  issue: Issue,
  checkParallel?: CheckParallelBranches,
): void {
  const graph = connect(edges);
  const order = topologicalOrder(vertices.keys(), graph);
  if (!order) {
    issue(
      "unsupported-loop-structure",
      "Structured positions cannot be determined for this cycle",
    );
    return;
  }
  const next = (id: string) =>
    (graph.outgoing.get(id) ?? []).map(({ target }) => target);
  const pairedJoins = new Set<string>();
  for (const split of order) {
    const branches = next(split);
    if (branches.length < 2) continue;
    const reachableCount = new Map<string, number>();
    for (const branch of branches)
      for (const id of walk(branch, next))
        reachableCount.set(id, (reachableCount.get(id) ?? 0) + 1);
    // The earliest shared vertex is the only possible boundary for the region.
    const join = order.find((id) => (reachableCount.get(id) ?? 0) > 1);
    if (
      join === undefined &&
      vertices.get(split) === "and" &&
      [...reachableCount.keys()].some((id) => vertices.get(id) === "boundary")
    ) {
      issue(
        "unjoined-parallel-loop-branch",
        "Parallel branches inside a loop must synchronize before leaving or repeating",
        split,
      );
      continue;
    }
    if (
      join !== undefined &&
      (vertices.get(join) !== (vertices.get(split) === "and" ? "and" : "xor") ||
        pairedJoins.has(join))
    ) {
      issue(
        "unmatched-gateway",
        "Branches must first rejoin at a matching, unshared gateway",
        split,
      );
      continue;
    }
    if (join !== undefined) pairedJoins.add(join);

    const regions = branches.map((branch) => walk(branch, next, join));
    if (vertices.get(split) === "and") checkParallel?.(regions);
    const afterJoin = join === undefined ? new Set<string>() : walk(join, next);
    const joinInputs =
      join === undefined ? [] : (graph.incoming.get(join) ?? []);
    const enteredByRegion = new Set<string>();
    for (const [index, region] of regions.entries()) {
      const branch = branches[index];
      const exits = joinInputs.filter(
        ({ source }) =>
          region.has(source) || (branch === join && source === split),
      );
      for (const input of exits) enteredByRegion.add(input.id);
      const edgesEnterOutside = [...region].some((id) =>
        (graph.incoming.get(id) ?? []).some(
          ({ source }) => source !== split && !region.has(source),
        ),
      );
      if (
        edgesEnterOutside ||
        [...region].some((id) => afterJoin.has(id)) ||
        exits.length > 1
      ) {
        issue(
          "crossing-branches",
          "A structured branch may only be entered from its split and rejoin once",
          split,
        );
        break;
      }
      const endsEarly = [...region].some((id) => next(id).length === 0);
      if (
        join !== undefined &&
        vertices.get(split) === "and" &&
        (exits.length !== 1 || endsEarly)
      ) {
        issue(
          "incomplete-parallel-join",
          "Every path of a synchronized branch must reach the join",
          split,
        );
        break;
      }
    }
    if (
      join !== undefined &&
      joinInputs.some(({ id }) => !enteredByRegion.has(id))
    ) {
      issue(
        "crossing-branches",
        "Join has an input outside its split region",
        join,
      );
    }
  }
  for (const id of order) {
    if ((graph.incoming.get(id)?.length ?? 0) > 1 && !pairedJoins.has(id))
      issue("unmatched-gateway", "Join has no matching structured split", id);
  }
}

function checkScope(
  vertices: ReadonlyMap<string, VertexKind>,
  edges: readonly Edge[],
  loops: readonly Loop[],
  scope: Loop | undefined,
  issue: Issue,
  checkParallel?: CheckParallelBranches,
): void {
  const inside = loops.filter(
    (loop) => !scope || (loop !== scope && subset(loop.body, scope.body)),
  );
  const direct = inside.filter(
    (loop) =>
      !inside.some(
        (parent) => parent !== loop && subset(loop.body, parent.body),
      ),
  );
  const collapsed = new Map<string, string>();
  for (const loop of direct) {
    for (const id of loop.body) collapsed.set(id, loop.header);
  }
  const reduced = new Map<string, VertexKind>();
  const represented = new Map<string, string[]>();
  for (const [id, kind] of vertices) {
    if (scope && !scope.body.has(id)) continue;
    const owner = collapsed.get(id);
    const representative = owner ?? id;
    reduced.set(representative, owner === undefined ? kind : "loop");
    if (checkParallel !== undefined) {
      const real = represented.get(representative) ?? [];
      real.push(id);
      represented.set(representative, real);
    }
  }
  const back = new Set(scope?.backEdges.map(({ id }) => id));
  const reducedEdges: Edge[] = [];
  for (const edge of edges) {
    if (scope && !scope.body.has(edge.source)) continue;
    const source = collapsed.get(edge.source) ?? edge.source;
    if (back.has(edge.id) || edge.id === scope?.exit.id) {
      const end = `:${edge.id}`;
      reduced.set(end, "boundary");
      reducedEdges.push({ ...edge, source, target: end });
      continue;
    }
    if (scope && !scope.body.has(edge.target)) continue;
    const target = collapsed.get(edge.target) ?? edge.target;
    if (source === target && collapsed.has(edge.source)) continue;
    reducedEdges.push({ ...edge, source, target });
  }
  checkRegions(
    reduced,
    reducedEdges,
    issue,
    checkParallel === undefined
      ? undefined
      : (regions) =>
          checkParallel(
            regions.map(
              (region) =>
                new Set([...region].flatMap((id) => represented.get(id) ?? [])),
            ),
          ),
  );
}

interface DataAccess {
  readonly id: string;
  readonly position: string;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly review?: BpmnParallelMultiInstance;
}

function* dataAccesses(
  nodes: readonly BpmnNode[],
  flows: readonly BpmnFlow[],
  fields: BpmnModel["fields"],
  position?: string,
): IterableIterator<DataAccess> {
  function expressionReads(
    expression: BpmnExpression | undefined,
  ): readonly string[] {
    return expression === undefined
      ? []
      : [...compileExpression({ ...expression, fields }).referencedFields];
  }
  for (const node of nodes) {
    if (node.kind === "subProcess") {
      yield* dataAccesses(
        node.scope.nodes,
        node.scope.flows,
        { ...fields, ...node.scope.fields },
        position ?? node.id,
      );
    } else if (node.kind === "messageStart" || node.kind === "messageCatch") {
      yield {
        id: node.id,
        position: node.id,
        reads: [],
        writes: node.bindings.map(({ target }) => target),
      };
    } else if (
      node.kind === "userTask" ||
      node.kind === "serviceTask" ||
      node.kind === "sendTask" ||
      node.kind === "businessRuleTask" ||
      node.kind === "scriptTask" ||
      node.kind === "callActivity"
    ) {
      const review = node.kind === "userTask" ? node.multiInstance : undefined;
      yield {
        id: node.id,
        position: position ?? node.id,
        reads: [
          ...node.inputs.map(({ source }) => source),
          ...expressionReads("loop" in node ? node.loop?.condition : undefined),
          ...(node.kind === "userTask" && node.recipientField !== undefined
            ? [node.recipientField]
            : []),
        ],
        writes:
          node.kind === "sendTask"
            ? []
            : node.outputs.map(({ target }) => target),
        ...(review === undefined ? {} : { review }),
      };
    }
  }
  for (const flow of flows) {
    if (flow.condition === undefined) continue;
    yield {
      id: flow.source,
      position: position ?? flow.source,
      reads: expressionReads(flow.condition),
      writes: [],
    };
  }
}

function parallelDataChecks(
  nodes: readonly BpmnNode[],
  flows: readonly BpmnFlow[],
  fields: BpmnModel["fields"],
  start: string,
  graph: Graph,
  issue: Issue,
): CheckParallelBranches | undefined {
  const accesses = [...dataAccesses(nodes, flows, fields)];
  const reviews = accesses.flatMap((access) =>
    access.review === undefined ? [] : [{ ...access, review: access.review }],
  );
  if (reviews.length === 0) return;
  for (const review of reviews) {
    const field = review.review.outputCollection.target;
    const beforePublication = walk(
      start,
      (id) => (graph.outgoing.get(id) ?? []).map(({ target }) => target),
      review.position,
    );
    for (const access of accesses) {
      // The enclosed graph checks ordering between its own accesses.
      if (access.position === review.position && review.position !== review.id)
        continue;
      if (access.id !== review.id && access.writes.includes(field))
        issue(
          "shared-multi-instance-output",
          `Only ${review.id} may publish ${field}`,
          access.id,
        );
      if (
        access.reads.includes(field) &&
        (access.id === review.id || beforePublication.has(access.position))
      )
        issue(
          "premature-multi-instance-output-read",
          `Read ${field} behind the completed ${review.id} activity`,
          access.id,
        );
    }
  }
  const alreadyReported = new Set<string>();
  return (regions) => {
    for (const review of reviews) {
      const region = regions.find((branch) => branch.has(review.position));
      if (region === undefined) continue;
      const fieldsInUse = new Set(review.reads);
      for (const access of accesses) {
        if (
          regions.some(
            (branch) => branch !== region && branch.has(access.position),
          ) &&
          access.writes.some((field) => fieldsInUse.has(field))
        ) {
          const key = `${review.id}/${access.id}`;
          if (alreadyReported.has(key)) continue;
          alreadyReported.add(key);
          issue(
            "concurrent-multi-instance-input-write",
            `A parallel activity can change inputs while ${review.id} is open`,
            access.id,
          );
        }
      }
    }
  };
}

export function validateGraph(
  nodes: readonly BpmnNode[],
  flows: readonly BpmnFlow[],
  fields: BpmnModel["fields"],
  starts: readonly string[],
  issue: Issue,
): boolean {
  if (nodes.length > MAX_VERTICES) {
    issue(
      "structure-check-unknown",
      `Structure analysis supports at most ${MAX_VERTICES} workflow nodes`,
    );
    return false;
  }
  const vertices = new Map<string, VertexKind>(
    nodes.map(({ id, kind }) => [id, kind]),
  );
  const boundaries = nodes.filter(
    (node) => node.kind === "boundaryTimer" || node.kind === "boundaryError",
  );
  const boundaryByActivity = new Map(
    boundaries.map(({ attachedTo, id }) => [attachedTo, id]),
  );
  const graphIssue: Issue = (code, message, id) =>
    issue(
      code,
      message,
      id === undefined ? undefined : (boundaryByActivity.get(id) ?? id),
    );
  const reminderAttachments = new Set(
    boundaries.flatMap((node) =>
      node.kind === "boundaryTimer" && node.interrupting === false
        ? [`:${node.id}`]
        : [],
    ),
  );
  // Attachment adds a structural edge without an XML Sequence Flow.
  const edges: Edge[] = [
    ...flows,
    ...boundaries.map(({ id, attachedTo }) => ({
      id: `:${id}`,
      source: attachedTo,
      target: id,
    })),
  ];
  const start = starts.length === 1 ? starts[0] : ":start";
  if (start === undefined) return false;
  if (starts.length > 1) {
    vertices.set(start, "xor");
    for (const target of starts)
      edges.push({ id: `:start:${target}`, source: start, target });
  }
  const graph = connect(edges);
  const reachable = walk(start, (id) =>
    (graph.outgoing.get(id) ?? []).map(({ target }) => target),
  );
  for (const node of nodes)
    if (!reachable.has(node.id))
      issue(
        "unreachable-node",
        "Executable node is unreachable from the start",
        node.id,
      );
  if (reachable.size !== vertices.size) return false;
  const checkParallel = parallelDataChecks(
    nodes,
    flows,
    fields,
    start,
    graph,
    issue,
  );

  const noTasks = new Set(
    nodes
      .filter(
        ({ kind }) =>
          kind !== "userTask" &&
          kind !== "serviceTask" &&
          kind !== "intermediateTimer" &&
          kind !== "sendTask" &&
          kind !== "messageCatch",
      )
      .map(({ id }) => id),
  );
  if (
    !topologicalOrder(
      noTasks,
      connect(
        edges.filter(
          ({ source, target }) => noTasks.has(source) && noTasks.has(target),
        ),
      ),
    )
  ) {
    issue(
      "taskless-cycle",
      "Every loop traversal must include a User or Service Task",
    );
    return false;
  }

  const loops = findLoops(
    start,
    reachable,
    edges,
    graph,
    vertices,
    graphIssue,
    reminderAttachments,
  );
  for (const loop of loops) {
    for (const boundary of boundaries) {
      const activityInLoop = loop.body.has(boundary.attachedTo);
      const reminderLeavesLoop =
        activityInLoop && reminderAttachments.has(`:${boundary.id}`);
      if (loop.body.has(boundary.id) !== activityInLoop && !reminderLeavesLoop)
        issue(
          boundary.kind === "boundaryTimer"
            ? "crossing-timer-loop"
            : "crossing-error-loop",
          "A Boundary Event must be in the same graph loop as its activity",
          boundary.id,
        );
    }
    checkScope(vertices, edges, loops, loop, graphIssue, checkParallel);
  }
  checkScope(vertices, edges, loops, undefined, graphIssue, checkParallel);
  return loops.length > 0;
}
