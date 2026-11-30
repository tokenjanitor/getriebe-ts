import {
  type CompiledExpression,
  compileExpression,
  type DecisionRule,
  expressionScriptEvaluator,
  type ScriptEvaluator,
  validateDecisionCoverage,
} from "@getriebe/expressions";
import type { NetDefinition, TransitionDefinition } from "@getriebe/petri";
import {
  decodeProcessValue,
  MAX_TIMER_DURATION_MS,
  type MessageBinding,
  type MessageContract,
  messageTypeKey,
  type ValueKind,
} from "@getriebe/process-values";
import { qualifyCallScope, validateCallBindings } from "./call.js";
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

export type WorkflowActivityKind =
  | "userTask"
  | "serviceTask"
  | "sendTask"
  | "messageCatch";

export interface ParallelMultiInstance {
  readonly inputField: string;
  readonly outputField: string;
  readonly completionCondition?: MultiInstanceCompletionCondition;
  readonly sequential?: false;
  readonly resourceId?: never;
  readonly roleByItem: Readonly<Record<string, string>>;
}

export interface MultiInstanceCompletionCondition extends WorkflowExpression {
  readonly outputItem: string;
}

export type MultiInstance = {
  readonly inputField: string;
  readonly outputField: string;
  readonly completionCondition?: MultiInstanceCompletionCondition;
  readonly sequential?: boolean;
} & (
  | { readonly resourceId: string; readonly roleByItem?: never }
  | {
      readonly resourceId?: never;
      readonly roleByItem: Readonly<Record<string, string>>;
    }
);

export interface WorkflowScriptTask {
  readonly id: string;
  readonly kind: "scriptTask";
  readonly scriptFormat: string;
  readonly script: string;
  readonly inputs: readonly {
    readonly name: string;
    readonly kind: ValueKind;
    readonly source: string;
  }[];
  readonly outputs: readonly [
    {
      readonly name: string;
      readonly kind: ValueKind;
      readonly target: string;
    },
  ];
}

export interface WorkflowCallBinding {
  readonly source: string;
  readonly target: string;
  readonly kind: ValueKind;
}

export interface WorkflowCallActivity {
  readonly id: string;
  readonly kind: "callActivity";
  readonly target: WorkflowDefinition;
  readonly inputs: readonly WorkflowCallBinding[];
  readonly outputs: readonly WorkflowCallBinding[];
}

export interface WorkflowDecisionTable {
  readonly tableId: string;
  readonly inputField: string;
  readonly outputField: string;
  readonly rules: readonly DecisionRule[];
}

interface FlowNode {
  readonly id: string;
  readonly requiredInputs?: readonly string[];
  readonly defaultFlowId?: string;
  readonly loop?: ActivityLoop;
  readonly multiInstance?: MultiInstance;
}

export interface WorkflowMessageStart {
  readonly id: string;
  readonly kind: "messageStart";
  readonly message: MessageContract;
  readonly bindings: readonly MessageBinding[];
}

export type WorkflowNode = FlowNode &
  (
    | {
        readonly kind:
          | "start"
          | "step"
          | "end"
          | "xor"
          | "and"
          | Exclude<WorkflowActivityKind, "serviceTask">;
      }
    | {
        readonly kind: "serviceTask";
        readonly errorCodes?: readonly string[];
      }
    | {
        readonly kind: "businessRuleTask";
        readonly decision: WorkflowDecisionTable;
      }
    | WorkflowMessageStart
    | WorkflowScriptTask
    | WorkflowCallActivity
    | {
        readonly kind: "subProcess";
        readonly scope: WorkflowScope;
      }
    | {
        readonly kind: "intermediateTimer";
        readonly durationMs: number;
      }
    | { readonly kind: "terminateEnd" }
    | { readonly kind: "errorEnd"; readonly errorCode: string }
    | {
        readonly kind: "boundaryError";
        readonly attachedTo: string;
        readonly errorCode: string;
      }
    | {
        readonly kind: "boundaryTimer";
        readonly attachedTo: string;
        readonly interrupting?: boolean;
        readonly durationMs: number;
      }
  );

export interface SequenceFlow {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly condition?: WorkflowExpression;
}

export interface WorkflowScope {
  readonly nodes: readonly WorkflowNode[];
  readonly flows: readonly SequenceFlow[];
  readonly fields?: Readonly<Record<string, ValueKind>>;
}

export interface WorkflowDefinition extends WorkflowScope {
  readonly id: string;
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
  | "invalid-activity"
  | "invalid-timer"
  | "invalid-call-binding"
  | "invalid-bpmn-error"
  | "invalid-multi-instance"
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

interface TimerPlan {
  readonly nodeId: string;
  readonly durationMs: number;
  readonly interrupting?: false;
  readonly transitionId: string;
}

interface ActivityPlan {
  readonly kind: WorkflowActivityKind | "intermediateTimer";
  readonly nodeId: string;
  readonly place: string;
  readonly completeTransitionId: string;
  readonly requiredInputs: readonly string[];
  readonly multiInstance?: MultiInstance;
  readonly roundInputFields?: Readonly<Record<string, ValueKind>>;
  readonly completionCondition?: {
    readonly outputItem: string;
    readonly expression: CompiledExpression;
  };
  readonly timer?: TimerPlan;
  readonly serviceErrors?: {
    readonly codes: ReadonlySet<string>;
    readonly handlers: ReadonlyMap<string, ErrorHandlerPlan>;
  };
}

interface ErrorHandlerPlan {
  readonly eventId: string;
  readonly transitionId: string;
}

export function isActivityKind(
  kind: WorkflowNode["kind"],
): kind is WorkflowActivityKind {
  return (
    kind === "userTask" ||
    kind === "serviceTask" ||
    kind === "sendTask" ||
    kind === "messageCatch"
  );
}

type Step =
  | {
      readonly kind: "terminate";
      readonly nodeId: string;
      readonly scopeId: string;
      readonly transitionId: string;
    }
  | {
      readonly kind: "throw-error";
      readonly nodeId: string;
      readonly transitionId: string;
      readonly errorCode: string;
    }
  | {
      readonly kind: "script";
      readonly nodeId: string;
      readonly inputPlace: string;
      readonly transitionId: string;
      readonly inputs: WorkflowScriptTask["inputs"];
      readonly output: WorkflowScriptTask["outputs"][0];
      readonly evaluate: ReturnType<ScriptEvaluator["compile"]>;
    }
  | {
      readonly kind: "decision";
      readonly nodeId: string;
      readonly inputPlace: string;
      readonly transitionId: string;
      readonly decision: WorkflowDecisionTable;
    }
  | {
      readonly kind: "fire";
      readonly nodeId: string;
      readonly transitionId: string;
      readonly activity?: ActivityPlan;
    }
  | {
      readonly kind: "scope";
      readonly nodeId: string;
      readonly transitionId: string;
      readonly emptyPlaces: readonly string[];
      readonly stage: "enter" | "leave";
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
      readonly activity?: ActivityPlan;
      readonly maximum?: number;
    };

export interface ScopePlan {
  readonly nodeId: string;
  readonly parentNodeId?: string;
  readonly call?: Pick<WorkflowCallActivity, "inputs" | "outputs"> & {
    readonly targetVersionId: string;
    readonly errorHandlers: ReadonlyMap<
      string,
      {
        readonly eventId: string;
        readonly transitionId: string;
      }
    >;
  };
  readonly waiting: string;
  readonly timer?: TimerPlan;
  readonly childPlaces: readonly string[];
  readonly fields: NonNullable<WorkflowScope["fields"]>;
}

interface ParallelJoinPlan {
  readonly nodeId: string;
  readonly inputs: readonly {
    readonly source: string;
    readonly place: string;
  }[];
}

interface CompiledDefinition {
  readonly hasNoneStart: boolean;
  readonly messageStarts: ReadonlyMap<
    string,
    { readonly place: string; readonly node: WorkflowMessageStart }
  >;
  readonly parallelJoins: readonly ParallelJoinPlan[];
  readonly scopes: ReadonlyMap<string, ScopePlan>;
  readonly scopeByNode: ReadonlyMap<string, string>;
  readonly net: NetDefinition;
  readonly key: string;
  readonly endIds: ReadonlySet<string>;
  readonly loops: ReadonlyMap<string, string>;
  readonly activities: ReadonlyMap<string, ActivityPlan>;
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
  scriptEvaluators: readonly ScriptEvaluator[],
): CompiledDefinition {
  validateId(definition.id);
  const endIds = new Set<string>();
  const elementIds = new Set<string>();
  const fieldIds = new Set<string>();
  const scopes = new Map<string, ScopePlan>();
  const scopeByNode = new Map<string, string>();
  const transitions: TransitionDefinition[] = [];
  const steps: Step[] = [];
  const loops = new Map<string, string>();
  const activities = new Map<string, ActivityPlan>();
  const parallelJoins: ParallelJoinPlan[] = [];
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
  function addElement(id: string): void {
    validateId(id);
    if (elementIds.has(id))
      throw new WorkflowDefinitionError(
        "duplicate-id",
        `Duplicate element ID ${id}`,
        id,
      );
    elementIds.add(id);
  }

  const messageStarts = new Map<
    string,
    { place: string; node: WorkflowMessageStart }
  >();
  const places = compileScope(
    definition,
    {
      fieldIds,
      scopes,
      scopeByNode,
      addElement,
      addTransition,
      endIds,
      steps,
      loops,
      activities,
      parallelJoins,
      scriptEvaluators,
      messageStarts,
    },
    initialPlace,
  );
  return {
    hasNoneStart: definition.nodes.some(({ kind }) => kind === "start"),
    messageStarts,
    key: JSON.stringify({
      id: definition.id,
      nodes: definition.nodes,
      flows: definition.flows,
      fields: definition.fields,
    }),
    endIds,
    loops,
    activities,
    parallelJoins,
    steps,
    scopes,
    scopeByNode,
    net: {
      places,
      transitions,
    },
  };
}

interface Compilation {
  readonly messageStarts: Map<
    string,
    { place: string; node: WorkflowMessageStart }
  >;
  readonly fieldIds: Set<string>;
  readonly scopes: Map<string, ScopePlan>;
  readonly scopeByNode: Map<string, string>;
  readonly addElement: (id: string) => void;
  readonly addTransition: (
    inputs: readonly string[],
    outputs: readonly string[],
  ) => string;
  readonly endIds: Set<string>;
  readonly steps: Step[];
  readonly loops: Map<string, string>;
  readonly activities: Map<string, ActivityPlan>;
  readonly parallelJoins: ParallelJoinPlan[];
  readonly scriptEvaluators: readonly ScriptEvaluator[];
}

function compileScope(
  scope: WorkflowScope,
  compilation: Compilation,
  entryPlace: string,
  owner?: string,
  inheritedFields: NonNullable<WorkflowScope["fields"]> = {},
  ownerExit?: { readonly waiting: string; readonly outputs: readonly string[] },
): string[] {
  const {
    fieldIds,
    scopes,
    scopeByNode,
    addElement,
    addTransition,
    endIds,
    steps,
    loops,
    activities,
  } = compilation;
  const ownFields = Object.freeze({ ...scope.fields });
  for (const field of Object.keys(ownFields)) {
    if (fieldIds.has(field))
      throw new WorkflowDefinitionError(
        "duplicate-id",
        `Duplicate workflow field ${field}`,
        field,
      );
    fieldIds.add(field);
  }
  const fields = { ...inheritedFields, ...ownFields };
  const nodes = new Map<string, NodeConnections>();
  const places = [entryPlace];
  const starts = new Set<string>();
  let noneStart: string | undefined;
  let hasEnd = false;
  for (const node of scope.nodes) {
    const { id, kind, loop, multiInstance } = node;
    addElement(id);
    if (owner !== undefined) scopeByNode.set(id, owner);
    if (
      kind !== "start" &&
      kind !== "messageStart" &&
      kind !== "step" &&
      kind !== "end" &&
      kind !== "xor" &&
      kind !== "and" &&
      kind !== "boundaryTimer" &&
      kind !== "boundaryError" &&
      kind !== "errorEnd" &&
      kind !== "intermediateTimer" &&
      kind !== "terminateEnd" &&
      kind !== "subProcess" &&
      kind !== "callActivity" &&
      kind !== "businessRuleTask" &&
      kind !== "scriptTask" &&
      !isActivityKind(kind)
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
      node.requiredInputs !== undefined &&
      (!isActivityKind(kind) ||
        node.requiredInputs.some((input) => !Object.hasOwn(fields, input)))
    ) {
      throw new WorkflowDefinitionError(
        "invalid-activity",
        "Required inputs must refer to declared data fields on an activity",
        id,
      );
    }
    if (
      loop !== undefined &&
      ((kind !== "step" && kind !== "userTask" && kind !== "serviceTask") ||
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
    if (
      multiInstance !== undefined &&
      (kind !== "userTask" ||
        loop !== undefined ||
        !Object.hasOwn(fields, multiInstance.inputField) ||
        fields[multiInstance.inputField] !== "string-list" ||
        !Object.hasOwn(fields, multiInstance.outputField) ||
        fields[multiInstance.outputField] !== "boolean-list" ||
        (multiInstance.roleByItem === undefined
          ? typeof multiInstance.resourceId !== "string" ||
            multiInstance.resourceId.length === 0
          : multiInstance.resourceId !== undefined ||
            Object.keys(multiInstance.roleByItem).length === 0 ||
            Object.values(multiInstance.roleByItem).some(
              (role) => typeof role !== "string" || role.length === 0,
            )))
    )
      throw new WorkflowDefinitionError(
        "invalid-multi-instance",
        "A Multi-Instance User Task requires a string list, a boolean result list and one role binding",
        id,
      );
    if (kind === "start") {
      if (noneStart !== undefined)
        throw new WorkflowDefinitionError(
          "invalid-start",
          "A workflow requires exactly one start node",
          id,
        );
      noneStart = id;
      starts.add(id);
    }
    if (node.kind === "messageStart") {
      const key = messageTypeKey(node.message.type);
      const assigned = new Set<string>();
      if (
        owner !== undefined ||
        compilation.messageStarts.has(key) ||
        node.bindings.some(({ field, target }) => {
          if (assigned.has(target)) return true;
          assigned.add(target);
          return (
            !Object.hasOwn(node.message.fields, field) ||
            !Object.hasOwn(fields, target) ||
            node.message.fields[field]?.kind !== fields[target]
          );
        })
      )
        throw new WorkflowDefinitionError(
          "invalid-start",
          "A distinct top-level Message Start requires type-compatible bindings to distinct fields",
          id,
        );
      const place = `message-start:${id}`;
      compilation.messageStarts.set(key, {
        place,
        node: structuredClone(node),
      });
      places.push(place);
      starts.add(id);
    }
    if (
      node.kind === "intermediateTimer" &&
      (!Number.isSafeInteger(node.durationMs) ||
        node.durationMs <= 0 ||
        node.durationMs > MAX_TIMER_DURATION_MS)
    )
      throw new WorkflowDefinitionError(
        "invalid-timer",
        "Expected a positive fixed timer duration in the supported millisecond range",
        id,
      );
    if (kind === "terminateEnd" && owner === undefined)
      throw new WorkflowDefinitionError(
        "unsupported-node",
        "Terminate End Event requires an embedded Sub-Process",
        id,
      );
    if (
      (node.kind === "errorEnd" || node.kind === "boundaryError") &&
      (typeof node.errorCode !== "string" || node.errorCode.trim() === "")
    )
      throw new WorkflowDefinitionError(
        "invalid-bpmn-error",
        "Expected an explicit nonempty BPMN Error code",
        id,
      );
    if (
      node.kind === "serviceTask" &&
      node.errorCodes !== undefined &&
      (node.errorCodes.some(
        (code) => typeof code !== "string" || code.trim() === "",
      ) ||
        new Set(node.errorCodes).size !== node.errorCodes.length)
    )
      throw new WorkflowDefinitionError(
        "invalid-bpmn-error",
        "Service Task error codes must be distinct and nonempty",
        id,
      );
    if (kind === "end" || kind === "terminateEnd" || kind === "errorEnd") {
      hasEnd = true;
      if (kind === "end" && owner === undefined) endIds.add(id);
    }
    nodes.set(id, { node, incoming: [], outgoing: [] });
  }
  if (starts.size === 0)
    throw new WorkflowDefinitionError(
      "invalid-start",
      "A workflow requires a Start Event",
    );

  if (owner !== undefined && !hasEnd)
    throw new WorkflowDefinitionError(
      "invalid-connections",
      "A Sub-Process requires an end node",
      owner,
    );

  const destinations = new Map<string, Set<string>>();
  for (const flow of scope.flows) {
    const { id, source, target } = flow;
    addElement(id);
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
    places.push(flowPlace(flow));
    origin.outgoing.push(flow);
    destination.incoming.push(flow);
  }

  for (const { node, incoming, outgoing } of nodes.values()) {
    const expectedIn =
      node.kind === "start" ||
      node.kind === "messageStart" ||
      node.kind === "boundaryTimer" ||
      node.kind === "boundaryError"
        ? 0
        : 1;
    const expectedOut =
      node.kind === "end" ||
      node.kind === "terminateEnd" ||
      node.kind === "errorEnd"
        ? 0
        : 1;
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
    if (node.kind === "and" && incoming.length > 1) {
      compilation.parallelJoins.push({
        nodeId: node.id,
        inputs: incoming.map((flow) => ({
          source: flow.source,
          place: flowPlace(flow),
        })),
      });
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

  const graph = new Map(nodes);
  const timers = new Map<
    string,
    {
      readonly id: string;
      readonly durationMs: number;
      readonly interrupting: boolean;
      readonly flow: SequenceFlow;
    }
  >();
  const handlers = new Map<
    string,
    Map<string, { id: string; flow: SequenceFlow }>
  >();
  for (const { node, outgoing } of nodes.values()) {
    if (node.kind !== "boundaryTimer" && node.kind !== "boundaryError")
      continue;
    const attached = graph.get(node.attachedTo);
    const flow = outgoing[0];
    if (node.kind === "boundaryError") {
      const codes = handlers.get(node.attachedTo) ?? new Map();
      if (
        (attached?.node.kind !== "callActivity" &&
          (attached?.node.kind !== "serviceTask" ||
            !attached.node.errorCodes?.includes(node.errorCode))) ||
        flow === undefined ||
        codes.has(node.errorCode)
      )
        throw new WorkflowDefinitionError(
          "invalid-bpmn-error",
          "Expected a distinct BPMN Error code on a local Call Activity or declared by a local Service Task",
          node.id,
        );
      codes.set(node.errorCode, { id: node.id, flow });
      handlers.set(node.attachedTo, codes);
    } else {
      if (
        (attached?.node.kind !== "userTask" &&
          attached?.node.kind !== "messageCatch" &&
          attached?.node.kind !== "subProcess" &&
          attached?.node.kind !== "callActivity") ||
        (node.interrupting !== undefined &&
          typeof node.interrupting !== "boolean") ||
        (node.interrupting === false && attached.node.kind !== "userTask") ||
        attached.node.loop !== undefined ||
        attached.node.multiInstance !== undefined ||
        timers.has(node.attachedTo) ||
        flow === undefined ||
        !Number.isSafeInteger(node.durationMs) ||
        node.durationMs <= 0 ||
        node.durationMs > MAX_TIMER_DURATION_MS
      ) {
        throw new WorkflowDefinitionError(
          "invalid-timer",
          "Expected one positive fixed-duration timer on an eligible activity or Message Catch Event",
          node.id,
        );
      }
      timers.set(node.attachedTo, {
        id: node.id,
        durationMs: node.durationMs,
        interrupting: node.interrupting !== false,
        flow,
      });
    }
    if (attached === undefined)
      throw new TypeError("Missing Boundary Event attachment");
    const attachment = {
      id: node.id,
      source: node.attachedTo,
      target: node.id,
    };
    graph.set(node.attachedTo, {
      ...attached,
      outgoing: [...attached.outgoing, attachment],
    });
    graph.set(node.id, { node, outgoing, incoming: [attachment] });
  }
  const visited = new Set<string>();
  const next = [...starts];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (visited.has(id)) continue;
    visited.add(id);
    for (const flow of graph.get(id)?.outgoing ?? []) next.push(flow.target);
  }
  if (visited.size !== nodes.size) {
    throw new WorkflowDefinitionError(
      "disconnected",
      "Every node must be reachable from the start",
      [...nodes.keys()].find((id) => !visited.has(id)),
    );
  }

  validateGraphLoops(graph, starts);

  const loopPlaces: string[] = [];
  const activityPlaces: string[] = [];
  function errorHandlerTransitions(
    nodeId: string,
    place: string,
  ): ReadonlyMap<string, ErrorHandlerPlan> {
    return new Map(
      [...(handlers.get(nodeId) ?? [])].map(([code, { id, flow }]) => [
        code,
        {
          eventId: id,
          transitionId: addTransition([place], [flowPlace(flow)]),
        },
      ]),
    );
  }

  function activityPlan(
    node: WorkflowNode,
    continuation: readonly string[],
  ): ActivityPlan | undefined {
    if (node.kind !== "intermediateTimer" && !isActivityKind(node.kind))
      return undefined;
    const place = `activity:${node.id}`;
    const timer = timers.get(node.id);
    const completeTransitionId = addTransition([place], continuation);
    const requiredInputs = Array.from(new Set(node.requiredInputs));
    const multiInstance = node.multiInstance;
    const roundInputFields = new Map<string, ValueKind>();
    const completion = multiInstance?.completionCondition;
    if (completion !== undefined && !completion.outputItem.trim())
      throw new WorkflowDefinitionError(
        "invalid-multi-instance",
        "A Completion Condition requires a named Boolean output item",
        node.id,
      );
    if (multiInstance?.sequential) {
      for (const field of requiredInputs) {
        if (field === multiInstance.inputField) continue;
        const kind = Object.hasOwn(fields, field) ? fields[field] : undefined;
        if (
          kind === undefined ||
          kind === "string-list" ||
          kind === "boolean-list"
        )
          throw new WorkflowDefinitionError(
            "invalid-multi-instance",
            `Expected a declared scalar input for ${field}`,
            node.id,
          );
        roundInputFields.set(field, kind);
      }
    }
    const plan: ActivityPlan = {
      kind: node.kind,
      nodeId: node.id,
      place,
      completeTransitionId,
      requiredInputs,
      ...(node.kind !== "serviceTask" || node.errorCodes === undefined
        ? {}
        : {
            serviceErrors: {
              codes: new Set(node.errorCodes),
              handlers: errorHandlerTransitions(node.id, place),
            },
          }),
      ...(completion === undefined
        ? {}
        : {
            completionCondition: {
              outputItem: completion.outputItem,
              expression: condition(completion, node.id, {
                [completion.outputItem]: "boolean",
              }),
            },
          }),
      ...(multiInstance?.sequential
        ? {
            roundInputFields: Object.freeze(
              Object.fromEntries(roundInputFields),
            ),
          }
        : {}),
      ...(multiInstance === undefined
        ? {}
        : {
            multiInstance:
              multiInstance.roleByItem === undefined
                ? { ...multiInstance }
                : {
                    ...multiInstance,
                    roleByItem: Object.freeze({ ...multiInstance.roleByItem }),
                  },
          }),
      ...(node.kind === "intermediateTimer"
        ? {
            timer: {
              nodeId: node.id,
              durationMs: node.durationMs,
              transitionId: completeTransitionId,
            },
          }
        : timer === undefined
          ? {}
          : {
              timer: {
                nodeId: timer.id,
                durationMs: timer.durationMs,
                // The selected activation and its pending deadline guard this transition.
                ...(timer.interrupting ? {} : { interrupting: false }),
                transitionId: addTransition(timer.interrupting ? [place] : [], [
                  flowPlace(timer.flow),
                ]),
              },
            }),
    };
    activities.set(node.id, plan);
    activityPlaces.push(place);
    return plan;
  }
  function condition(
    expression: WorkflowExpression,
    id: string,
    conditionFields = fields,
  ): CompiledExpression {
    try {
      return compileExpression({
        ...expression,
        fields: conditionFields,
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
    if (node.kind === "boundaryTimer" || node.kind === "boundaryError")
      continue;
    const nodeId = node.id;
    const inputs =
      node.kind === "start"
        ? [entryPlace]
        : node.kind === "messageStart"
          ? [`message-start:${nodeId}`]
          : incoming.map(flowPlace);
    const outputs = outgoing.map(flowPlace);
    if (node.kind === "errorEnd") {
      steps.push({
        kind: "throw-error",
        nodeId,
        errorCode: node.errorCode,
        transitionId: addTransition(inputs, []),
      });
    } else if (node.kind === "terminateEnd") {
      if (owner === undefined || ownerExit === undefined)
        throw new TypeError("Missing Terminate scope");
      steps.push({
        kind: "terminate",
        nodeId,
        scopeId: owner,
        transitionId: addTransition(
          [...inputs, ownerExit.waiting],
          ownerExit.outputs,
        ),
      });
    } else if (node.kind === "subProcess" || node.kind === "callActivity") {
      const waiting = `scope:${nodeId}`;
      const childEntry = `scope-start:${nodeId}`;
      const enter = addTransition(inputs, [waiting, childEntry]);
      steps.push({
        kind: "scope",
        stage: "enter",
        nodeId,
        transitionId: enter,
        emptyPlaces: [waiting],
      });
      const isCall = node.kind === "callActivity";
      const childScope = isCall
        ? qualifyCallScope(nodeId, node.target)
        : node.scope;
      if (isCall) validateCallBindings(node, fields);
      const childPlaces = compileScope(
        childScope,
        isCall ? { ...compilation, fieldIds: new Set() } : compilation,
        childEntry,
        nodeId,
        isCall ? {} : fields,
        { waiting, outputs },
      );
      const timer = timers.get(nodeId);
      scopes.set(nodeId, {
        ...(timer === undefined
          ? {}
          : {
              timer: {
                nodeId: timer.id,
                durationMs: timer.durationMs,
                transitionId: addTransition([waiting], [flowPlace(timer.flow)]),
              },
            }),
        nodeId,
        ...(owner === undefined ? {} : { parentNodeId: owner }),
        waiting,
        childPlaces,
        fields: Object.freeze({ ...childScope.fields }),
        ...(isCall
          ? {
              call: {
                inputs: node.inputs,
                outputs: node.outputs,
                targetVersionId: node.target.id,
                errorHandlers: errorHandlerTransitions(nodeId, waiting),
              },
            }
          : {}),
      });
      places.push(waiting, ...childPlaces);
      steps.push({
        kind: "scope",
        stage: "leave",
        nodeId,
        transitionId: addTransition([waiting], outputs),
        emptyPlaces: childPlaces,
      });
    } else if (node.kind === "scriptTask") {
      const inputPlace = inputs[0];
      if (inputPlace === undefined)
        throw new Error("Script Task has no incoming flow");
      const evaluate = compileScriptTask(
        node,
        fields,
        compilation.scriptEvaluators,
      );
      steps.push({
        kind: "script",
        nodeId,
        inputPlace,
        transitionId: addTransition(inputs, outputs),
        inputs: node.inputs.map((input) => ({ ...input })),
        output: { ...node.outputs[0] },
        evaluate,
      });
    } else if (node.kind === "businessRuleTask") {
      const inputPlace = inputs[0];
      if (inputPlace === undefined)
        throw new Error("Business Rule Task has no incoming flow");
      steps.push({
        kind: "decision",
        nodeId,
        inputPlace,
        transitionId: addTransition(inputs, outputs),
        decision: compileDecision(node.decision, fields, nodeId),
      });
    } else if (node.kind === "xor" && outgoing.length > 1) {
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
      loopPlaces.push(place);
      const activity = activityPlan(node, [place]);
      const workPlace = activity?.place ?? place;
      steps.push({
        kind: "loop",
        nodeId,
        firstTransitionId: addTransition(inputs, [workPlace]),
        firstExitId: addTransition(inputs, outputs),
        iterationTransitionId: addTransition([place], [workPlace]),
        exitId: addTransition([place], outputs),
        condition: condition(node.loop.condition, nodeId),
        testBefore: node.loop.testBefore,
        ...(activity === undefined ? {} : { activity }),
        ...(node.loop.maximum === undefined
          ? {}
          : { maximum: node.loop.maximum }),
      });
    } else {
      const activity = activityPlan(node, outputs);
      steps.push({
        kind: "fire",
        nodeId,
        transitionId: addTransition(
          inputs,
          activity === undefined ? outputs : [activity.place],
        ),
        ...(activity === undefined ? {} : { activity }),
      });
    }
  }
  return [...places, ...loopPlaces, ...activityPlaces];
}

function compileScriptTask(
  task: WorkflowScriptTask,
  fields: Readonly<Record<string, ValueKind>>,
  scriptEvaluators: readonly ScriptEvaluator[],
): ReturnType<ScriptEvaluator["compile"]> {
  try {
    const evaluator =
      scriptEvaluators.find(({ format }) => format === task.scriptFormat) ??
      (task.scriptFormat === expressionScriptEvaluator.format
        ? expressionScriptEvaluator
        : undefined);
    if (evaluator === undefined)
      throw new TypeError(`No Script Task evaluator for ${task.scriptFormat}`);
    const [output] = task.outputs;
    if (
      task.outputs.length !== 1 ||
      output === undefined ||
      !output.name.trim() ||
      !Object.hasOwn(fields, output.target) ||
      fields[output.target] !== output.kind
    )
      throw new TypeError(
        "A Script Task requires one bound Data Output of the declared type",
      );
    const inputKinds = new Map<string, ValueKind>();
    for (const { name, kind, source } of task.inputs) {
      if (
        !name.trim() ||
        inputKinds.has(name) ||
        !Object.hasOwn(fields, source) ||
        fields[source] !== kind
      )
        throw new TypeError(
          "Script inputs must have unique names and bind to fields of the declared type",
        );
      inputKinds.set(name, kind);
    }
    return evaluator.compile(
      task.script,
      Object.fromEntries(inputKinds),
      output.kind,
    );
  } catch (cause) {
    throw new WorkflowDefinitionError(
      "invalid-activity",
      cause instanceof Error ? cause.message : "Invalid Script Task",
      task.id,
      { cause },
    );
  }
}

function compileDecision(
  decision: WorkflowDecisionTable,
  fields: Readonly<Record<string, ValueKind>>,
  nodeId: string,
): WorkflowDecisionTable {
  try {
    validateId(decision.tableId);
    if (
      fields[decision.inputField] !== "decimal" ||
      fields[decision.outputField] !== "string-list" ||
      decision.rules.length === 0
    )
      throw new TypeError(
        "A decision requires a bound decimal, a bound string list and at least one rule",
      );
    const ids = new Set<string>();
    const rules = decision.rules.map(({ id, lower, upper, output }) => {
      validateId(id);
      if (ids.has(id)) throw new TypeError(`Duplicate decision rule ID ${id}`);
      ids.add(id);
      return {
        id,
        ...(lower === undefined
          ? {}
          : {
              lower: {
                value: decodeProcessValue("decimal", lower.value.value),
                inclusive: lower.inclusive,
              },
            }),
        ...(upper === undefined
          ? {}
          : {
              upper: {
                value: decodeProcessValue("decimal", upper.value.value),
                inclusive: upper.inclusive,
              },
            }),
        output: decodeProcessValue("string-list", output).value,
      };
    });
    validateDecisionCoverage(rules);
    return { ...decision, rules };
  } catch (cause) {
    throw new WorkflowDefinitionError(
      "invalid-activity",
      cause instanceof Error ? cause.message : "Invalid Business Rule Task",
      nodeId,
      { cause },
    );
  }
}
