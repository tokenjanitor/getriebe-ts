import {
  EXPRESSION_SCRIPT_FORMAT,
  expressionScriptEvaluator,
  JAVASCRIPT_SCRIPT_FORMAT,
} from "@getriebe/expressions";
import { readMessageExchanges } from "./conversation.js";
import { readDecisionTable } from "./decision.js";
import { readBoundaryError, readErrorCode } from "./error-event.js";
import { validateGraph } from "./graph.js";
import {
  type MessageDeclaration,
  readMessageEvent,
  readMessages,
  readSendTask,
} from "./message.js";
import type {
  BpmnCapability,
  BpmnDiagnostic,
  BpmnFlow,
  BpmnImportOptions,
  BpmnImportResult,
  BpmnModel,
  BpmnNode,
  BpmnProcessInterface,
  BpmnScope,
} from "./model.js";
import { readMultiInstance } from "./multi-instance.js";
import { readOperationBinding, readOperations } from "./operation.js";
import {
  localRef,
  type ReadContext,
  readActivityLoop,
  readExpression,
  readFields,
  readItemTypes,
  readPortSpecification,
  readRecipientField,
  readResource,
  readTaskData,
  required,
  xmlBoolean,
} from "./profile.js";
import {
  connectorAttributes,
  readConnectorBinding,
} from "./service-connector.js";
import { readBoundaryTimer, readIntermediateTimer } from "./timer.js";
import {
  attr,
  BPMN_DI_NAMESPACE,
  BPMN_NAMESPACE,
  bpmn,
  checkAttributes,
  checkChildren,
  checkIds,
  children,
  type Element,
  EXTENSION_NAMESPACE,
  error,
  named,
  parseDocument,
  qname,
  XSD_NAMESPACE,
} from "./xml.js";

export { checkDecisionInterchange } from "./decision-interchange.js";
export type * from "./model.js";
export { BPMN_NAMESPACE, EXTENSION_NAMESPACE } from "./xml.js";

const drawingElements = [
  "documentation",
  "textAnnotation",
  "association",
  "group",
  "laneSet",
];
const vertexElements = [
  "startEvent",
  "endEvent",
  "exclusiveGateway",
  "parallelGateway",
  "eventBasedGateway",
  "userTask",
  "serviceTask",
  "sendTask",
  "businessRuleTask",
  "scriptTask",
  "boundaryEvent",
  "intermediateCatchEvent",
  "subProcess",
  "callActivity",
];
const scopeElements = [
  ...drawingElements,
  ...vertexElements,
  "sequenceFlow",
  "dataObject",
  "property",
];
const taskDataElements = [
  "ioSpecification",
  "dataInputAssociation",
  "dataOutputAssociation",
];

interface ReadNodeContext extends ReadContext {
  readonly scriptEvaluators: NonNullable<BpmnImportOptions["scriptEvaluators"]>;
  readonly locations: ReadonlyMap<string, Element>;
  readonly imports: readonly Element[];
  readonly errors: ReadonlyMap<string, Element>;
  readonly messages: ReadonlyMap<string, MessageDeclaration>;
  readonly operations: ReturnType<typeof readOperations>;
  readonly capabilities: Set<BpmnCapability>;
}

export function scriptTaskCapability(format: string) {
  switch (format) {
    case EXPRESSION_SCRIPT_FORMAT:
      return "script-task-expression";
    case JAVASCRIPT_SCRIPT_FORMAT:
      return "script-task-javascript";
    default:
      return undefined;
  }
}

export function nodeUsesCapability(
  node: BpmnNode,
  capability: BpmnCapability,
): boolean {
  return (
    (capability === "message-start" && node.kind === "messageStart") ||
    (capability === "message-or-timer" && node.kind === "eventBasedGateway") ||
    (capability === "correlated-messages" &&
      (node.kind === "sendTask" || node.kind === "messageCatch")) ||
    (capability === "http-service-fault" &&
      node.kind === "serviceTask" &&
      node.connector?.httpFaultRules !== undefined) ||
    (capability === "service-operation" &&
      node.kind === "serviceTask" &&
      node.operation !== undefined) ||
    (node.kind === "userTask" &&
      node.multiInstance !== undefined &&
      (capability ===
        (node.multiInstance.sequential
          ? "sequential-multi-instance"
          : "parallel-multi-instance") ||
        (capability === "multi-instance-fixed-role" &&
          node.multiInstance.resourceId !== undefined) ||
        (capability === "multi-instance-completion-condition" &&
          node.multiInstance.completionCondition !== undefined))) ||
    (capability === "bpmn-error" &&
      (node.kind === "errorEnd" || node.kind === "boundaryError")) ||
    (node.kind === "scriptTask" &&
      scriptTaskCapability(node.scriptFormat) === capability)
  );
}

export function* bpmnNodes(
  scope: BpmnScope,
): Generator<BpmnNode, void, undefined> {
  for (const node of scope.nodes) {
    yield node;
    if (node.kind === "subProcess") yield* bpmnNodes(node.scope);
  }
}

export function findBpmnNode(
  scope: BpmnScope,
  id: string,
): BpmnNode | undefined {
  for (const node of bpmnNodes(scope)) {
    if (node.id === id) return node;
  }
  return undefined;
}

/** The part of a process that can execute through its None Start Event. */
export function noneStartScope(scope: BpmnScope): BpmnScope {
  if (!scope.nodes.some(({ kind }) => kind === "messageStart")) return scope;
  const nextByNode = new Map<string, string[]>();
  function connect(source: string, target: string): void {
    const targets = nextByNode.get(source) ?? [];
    targets.push(target);
    nextByNode.set(source, targets);
  }
  for (const { source, target } of scope.flows) connect(source, target);
  for (const node of scope.nodes)
    if (node.kind === "boundaryTimer" || node.kind === "boundaryError")
      connect(node.attachedTo, node.id);
  const none = scope.nodes.find(({ kind }) => kind === "start");
  const active = new Set<string>();
  const pending = none === undefined ? [] : [none.id];
  for (const id of pending) {
    if (active.has(id)) continue;
    active.add(id);
    pending.push(...(nextByNode.get(id) ?? []));
  }
  return {
    ...scope,
    nodes: scope.nodes.filter(({ id }) => active.has(id)),
    flows: scope.flows.filter(
      ({ source, target }) => active.has(source) && active.has(target),
    ),
  };
}

interface LocatedNode {
  readonly node: BpmnNode;
  readonly element: Element;
}

interface LocatedFlow {
  readonly flow: BpmnFlow;
  readonly element: Element;
}

function readNode(
  element: Element,
  context: ReadNodeContext,
): LocatedNode | undefined {
  if (bpmn(element, "boundaryEvent")) {
    const node = named(element, "errorEventDefinition").length
      ? readBoundaryError(element, context)
      : readBoundaryTimer(element, context);
    return node === undefined ? undefined : { node, element };
  }
  if (
    named(element, "errorEventDefinition").length > 0 &&
    !bpmn(element, "endEvent")
  ) {
    error(
      context.issues,
      "unsupported-error-event",
      "An Error Event must be an Error End Event or an interrupting Error Boundary Event on a Call Activity",
      element,
    );
    return;
  }
  if (bpmn(element, "intermediateCatchEvent")) {
    const id = attr(element, "id");
    const node =
      named(element, "messageEventDefinition").length > 0 && id !== undefined
        ? readMessageEvent(
            element,
            id,
            context,
            context.messages,
            "messageCatch",
          )
        : readIntermediateTimer(element, context);
    return node === undefined ? undefined : { node, element };
  }
  const { issues, namespace } = context;
  const id = required(element, "id", issues);
  if (id === undefined) return;
  if (bpmn(element, "sendTask")) {
    const node = readSendTask(element, id, context, context.messages);
    return node === undefined ? undefined : { element, node };
  }
  const common = ["id", "name"];
  const flowNodeChildren = ["incoming", "outgoing", "documentation"];
  if (bpmn(element, "subProcess")) {
    checkAttributes(
      element,
      [...common, "triggeredByEvent", "isForCompensation"],
      issues,
    );
    checkChildren(element, [...flowNodeChildren, ...scopeElements], issues);
    if (xmlBoolean(element, "triggeredByEvent", issues))
      error(
        issues,
        "unsupported-event-subprocess",
        "An embedded Sub-Process must start through its incoming Sequence Flow",
        element,
      );
    if (xmlBoolean(element, "isForCompensation", issues))
      error(
        issues,
        "unsupported-compensation",
        "Compensation is outside this profile",
        element,
      );
    context.capabilities.add("embedded-subprocess");
    const scope = readScope(element, context);
    return { element, node: { id, kind: "subProcess", scope } };
  }
  if (bpmn(element, "startEvent") || bpmn(element, "endEvent")) {
    const start = bpmn(element, "startEvent");
    if (start && named(element, "messageEventDefinition").length > 0) {
      const parent = element.parentNode;
      if (parent?.nodeType !== 1 || !bpmn(parent as Element, "process")) {
        error(
          issues,
          "unsupported-message-start",
          "A Message Start Event must belong to the top-level process",
          element,
        );
        return;
      }
      const node = readMessageEvent(
        element,
        id,
        context,
        context.messages,
        "messageStart",
      );
      return node === undefined ? undefined : { element, node };
    }
    checkAttributes(element, common, issues);
    if (!start && named(element, "errorEventDefinition").length > 0) {
      checkChildren(
        element,
        [...flowNodeChildren, "errorEventDefinition"],
        issues,
      );
      const errorCode = readErrorCode(element, context);
      return errorCode === undefined
        ? undefined
        : { element, node: { id, kind: "errorEnd", errorCode } };
    }
    const parent = element.parentNode;
    const supportsTerminate =
      !start && parent?.nodeType === 1 && bpmn(parent as Element, "subProcess");
    const terminations = supportsTerminate
      ? named(element, "terminateEventDefinition")
      : [];
    checkChildren(
      element,
      supportsTerminate
        ? [...flowNodeChildren, "terminateEventDefinition"]
        : flowNodeChildren,
      issues,
    );
    for (const definition of terminations) {
      checkAttributes(definition, ["id"], issues);
      checkChildren(definition, ["documentation"], issues);
    }
    if (terminations.length > 1)
      error(
        issues,
        "unsupported-terminate-end",
        "Expected one Terminate Event Definition in an embedded Sub-Process",
        element,
      );
    return {
      element,
      node: {
        id,
        kind: start
          ? "start"
          : terminations.length === 0
            ? "end"
            : "terminateEnd",
      },
    };
  }
  if (bpmn(element, "eventBasedGateway")) {
    checkAttributes(
      element,
      [...common, "gatewayDirection", "instantiate", "eventGatewayType"],
      issues,
    );
    checkChildren(element, flowNodeChildren, issues);
    if (
      xmlBoolean(element, "instantiate", issues) ||
      ![undefined, "Exclusive"].includes(attr(element, "eventGatewayType")) ||
      ![undefined, "Unspecified", "Diverging"].includes(
        attr(element, "gatewayDirection"),
      )
    )
      error(
        issues,
        "unsupported-event-gateway",
        "Expected a non-instantiating exclusive Event-Based Gateway",
        element,
      );
    return { element, node: { id, kind: "eventBasedGateway" } };
  }
  if (bpmn(element, "exclusiveGateway") || bpmn(element, "parallelGateway")) {
    const xor = bpmn(element, "exclusiveGateway");
    checkAttributes(
      element,
      [...common, "gatewayDirection", ...(xor ? ["default"] : [])],
      issues,
    );
    checkChildren(element, flowNodeChildren, issues);
    const rawDefault = attr(element, "default");
    const defaultFlowId =
      rawDefault === undefined
        ? undefined
        : localRef(rawDefault, element, namespace);
    if (rawDefault !== undefined && defaultFlowId === undefined) {
      error(
        issues,
        "invalid-default",
        "Expected a local default flow reference",
        element,
      );
    }
    return {
      element,
      node: xor
        ? {
            id,
            kind: "xor",
            ...(defaultFlowId === undefined ? {} : { defaultFlowId }),
          }
        : { id, kind: "and" },
    };
  }
  if (bpmn(element, "callActivity")) {
    checkAttributes(element, [...common, "calledElement"], issues);
    checkChildren(element, [...flowNodeChildren, ...taskDataElements], issues);
    const called = attr(element, "calledElement") ?? "";
    const reference = called.includes(":")
      ? qname(called, element, null)
      : undefined;
    if (!reference?.namespace) {
      error(
        issues,
        "invalid-called-element",
        "Expected a namespace-qualified calledElement",
        element,
      );
      return;
    }
    const importLocation = context.imports
      .filter(
        (entry) =>
          attr(entry, "namespace")?.trim() === reference.namespace &&
          attr(entry, "importType")?.trim() === BPMN_NAMESPACE,
      )
      .map((entry) => attr(entry, "location")?.trim())
      .find((location) => location);
    if (importLocation === undefined) {
      error(
        issues,
        "missing-call-import",
        "Expected a BPMN Import with a location for the calledElement namespace",
        element,
      );
      return;
    }
    const { inputs, outputs } = readTaskData(element, context, true);
    context.capabilities.add("call-activity");
    return {
      element,
      node: {
        id,
        kind: "callActivity",
        target: {
          targetNamespace: reference.namespace,
          processId: reference.local,
        },
        importLocation,
        inputs,
        outputs,
      },
    };
  }
  if (bpmn(element, "scriptTask")) {
    checkAttributes(element, [...common, "scriptFormat"], issues);
    checkChildren(
      element,
      [...flowNodeChildren, ...taskDataElements, "script"],
      issues,
    );
    const scriptFormat = required(element, "scriptFormat", issues);
    if (scriptFormat === undefined) return;
    const capability = scriptTaskCapability(scriptFormat);
    if (capability === undefined) {
      error(
        issues,
        "unsupported-script-format",
        `Unsupported Script Task format ${scriptFormat}`,
        element,
      );
      return;
    }
    const evaluator =
      scriptFormat === EXPRESSION_SCRIPT_FORMAT
        ? expressionScriptEvaluator
        : context.scriptEvaluators.find(
            ({ format }) => format === scriptFormat,
          );
    if (evaluator === undefined) {
      error(
        issues,
        "missing-capability",
        `Configured runtime lacks ${capability} (${scriptFormat})`,
        element,
      );
      return;
    }
    const scripts = named(element, "script");
    const source = scripts[0];
    const script = source?.textContent ?? "";
    if (scripts.length !== 1 || source === undefined || script.trim() === "") {
      error(
        issues,
        "invalid-script",
        "Expected one nonempty inline script",
        element,
      );
      return;
    }
    checkAttributes(source, [], issues);
    checkChildren(source, [], issues);
    const portDiagnosticStart = issues.length;
    const data = readTaskData(element, context);
    for (const [offset, diagnostic] of issues
      .slice(portDiagnosticStart)
      .entries())
      issues[portDiagnosticStart + offset] = { ...diagnostic, elementId: id };
    const [output] = data.outputs;
    if (data.outputPorts.size !== 1 || output === undefined) {
      error(
        issues,
        "invalid-script-ports",
        "A Script Task requires one bound Data Output",
        element,
      );
      return;
    }
    if (!output.name.trim() || data.inputs.some(({ name }) => !name.trim())) {
      error(
        issues,
        "invalid-script-ports",
        "Script Task port names must be nonempty",
        element,
      );
      return;
    }
    if (issues.length > portDiagnosticStart) return;
    try {
      evaluator.compile(
        script,
        Object.fromEntries(data.inputs.map(({ name, kind }) => [name, kind])),
        output.kind,
      );
    } catch (cause) {
      error(
        issues,
        "invalid-script",
        cause instanceof Error ? cause.message : "Could not compile script",
        element,
      );
      return;
    }
    context.capabilities.add(capability);
    return {
      element,
      node: {
        id,
        kind: "scriptTask",
        inputs: data.inputs,
        outputs: [output],
        scriptFormat,
        script,
      },
    };
  }
  const user = bpmn(element, "userTask");
  const rule = bpmn(element, "businessRuleTask");
  const service = !user && !rule;
  checkAttributes(
    element,
    [...common, "implementation", ...(service ? ["operationRef"] : [])],
    issues,
    [
      ...(user || rule
        ? []
        : ["handler", ...connectorAttributes].map((local) => ({
            namespace: EXTENSION_NAMESPACE,
            local,
          }))),
    ],
  );
  checkChildren(
    element,
    [
      ...flowNodeChildren,
      ...taskDataElements,
      ...(rule ? [] : ["standardLoopCharacteristics"]),
      ...(rule ? ["extensionElements"] : []),
      ...(user
        ? [
            "potentialOwner",
            "humanPerformer",
            "multiInstanceLoopCharacteristics",
          ]
        : []),
    ],
    issues,
  );
  const implementation = attr(element, "implementation");
  if (implementation !== undefined && implementation !== "##unspecified") {
    error(
      issues,
      "unsupported-task-implementation",
      "Explicit external task implementations are outside this profile",
      element,
    );
  }
  if (service) {
    const operationRef = attr(element, "operationRef");
    const connectorBound = connectorAttributes.some((key) =>
      element.hasAttributeNS(EXTENSION_NAMESPACE, key),
    );
    const binding =
      operationRef === undefined
        ? undefined
        : readOperationBinding(
            element,
            operationRef,
            context.operations,
            context,
          );
    if (operationRef !== undefined && binding === undefined) return;
    const connector = connectorBound
      ? readConnectorBinding(element, issues, binding?.operation)
      : undefined;
    if (connectorBound && connector === undefined) return;
    const data = binding ?? readTaskData(element, context);
    const loop = readActivityLoop(element, context);
    const base = {
      id,
      inputs: data.inputs,
      outputs: data.outputs,
      ...(loop === undefined ? {} : { loop }),
      kind: "serviceTask",
      ...(binding === undefined ? {} : { operation: binding.operation }),
    } as const;
    if (connector !== undefined)
      return { element, node: { ...base, connector } };
    const handler = element.getAttributeNS(EXTENSION_NAMESPACE, "handler");
    if (
      handler === null ||
      handler.trim() === "" ||
      handler.trim() !== handler
    ) {
      error(
        issues,
        "missing-handler",
        "Expected a Getriebe handler name",
        element,
      );
      return;
    }
    return {
      element,
      node: {
        ...base,
        handler,
      },
    };
  }
  const data = readTaskData(element, context);
  if (rule) {
    const decision = readDecisionTable(element, data, context);
    const [input] = data.inputs;
    const [output] = data.outputs;
    return decision === undefined || input === undefined || output === undefined
      ? undefined
      : {
          element,
          node: {
            id,
            kind: "businessRuleTask",
            inputs: [input],
            outputs: [output],
            decision,
          },
        };
  }
  const loop = readActivityLoop(element, context);
  const base = {
    id,
    inputs: data.inputs,
    outputs: data.outputs,
    ...(loop === undefined ? {} : { loop }),
  };
  if (named(element, "multiInstanceLoopCharacteristics").length > 0) {
    const multiInstance = readMultiInstance(element, data, context);
    return multiInstance === undefined
      ? undefined
      : { element, node: { ...base, kind: "userTask", multiInstance } };
  }
  const resourceId = readResource(element, context);
  const recipientField = readRecipientField(element, context);
  if (resourceId === undefined && recipientField === undefined) {
    error(
      issues,
      "missing-task-assignment",
      "A User Task requires a role or a personal recipient",
      element,
    );
    return;
  }
  return {
    element,
    node: {
      ...base,
      kind: "userTask",
      ...(resourceId === undefined ? {} : { resourceId }),
      ...(recipientField === undefined ? {} : { recipientField }),
    },
  };
}

function readFlow(
  element: Element,
  context: ReadContext,
): LocatedFlow | undefined {
  const { issues, namespace } = context;
  checkAttributes(
    element,
    ["id", "name", "sourceRef", "targetRef", "isImmediate"],
    issues,
  );
  checkChildren(element, ["conditionExpression", "documentation"], issues);
  const immediate = attr(element, "isImmediate");
  if (immediate !== undefined && immediate !== "true" && immediate !== "1")
    error(
      issues,
      "unsupported-sequence-flow",
      "Executable Sequence Flows must be immediate",
      element,
    );
  const id = required(element, "id", issues);
  const rawSource = required(element, "sourceRef", issues);
  const rawTarget = required(element, "targetRef", issues);
  const source =
    rawSource === undefined
      ? undefined
      : localRef(rawSource, element, namespace);
  const target =
    rawTarget === undefined
      ? undefined
      : localRef(rawTarget, element, namespace);
  if (source === undefined || target === undefined) {
    error(
      issues,
      "invalid-flow-reference",
      "Sequence Flow must connect local workflow nodes",
      element,
    );
    return;
  }
  const conditions = named(element, "conditionExpression");
  if (conditions.length > 1)
    error(
      issues,
      "invalid-condition",
      "A Sequence Flow may have one condition",
      element,
    );
  const condition =
    conditions[0] && readExpression(conditions[0], context, "boolean");
  return id === undefined
    ? undefined
    : {
        element,
        flow: {
          id,
          source,
          target,
          ...(condition === undefined ? {} : { condition }),
        },
      };
}

function checkReferences(
  element: Element,
  direction: "incoming" | "outgoing",
  flows: readonly LocatedFlow[],
  context: ReadContext,
): readonly (string | undefined)[] | undefined {
  const refs = named(element, direction);
  if (refs.length === 0) return undefined;
  const declared = refs.map((ref) => {
    checkAttributes(ref, [], context.issues);
    checkChildren(ref, [], context.issues);
    return localRef(ref.textContent ?? "", ref, context.namespace);
  });
  const expected = new Set(flows.map(({ flow }) => flow.id));
  if (
    declared.length !== expected.size ||
    new Set(declared).size !== declared.length ||
    declared.some((id) => id === undefined || !expected.has(id))
  ) {
    error(
      context.issues,
      "inconsistent-flow-references",
      `The ${direction} list must identify each connected flow once`,
      element,
    );
    return undefined;
  }
  return declared;
}

function checkNodeFlows(
  { node, element }: LocatedNode,
  incoming: readonly LocatedFlow[],
  outgoing: readonly LocatedFlow[],
  context: ReadContext,
): void {
  const { issues } = context;
  checkReferences(element, "incoming", incoming, context);
  const order = checkReferences(element, "outgoing", outgoing, context);
  const inputs = incoming.length;
  const outputs = outgoing.length;
  const start = node.kind === "start" || node.kind === "messageStart";
  if (
    start ||
    node.kind === "end" ||
    node.kind === "terminateEnd" ||
    node.kind === "errorEnd"
  ) {
    if (
      (start && (inputs !== 0 || outputs !== 1)) ||
      (!start && (inputs !== 1 || outputs !== 0))
    )
      error(
        issues,
        "invalid-event-degree",
        "Expected one outgoing flow at the start or one incoming flow at the end",
        element,
      );
  } else if (node.kind === "eventBasedGateway") {
    if (inputs !== 1 || outputs !== 2)
      error(
        issues,
        "invalid-event-gateway",
        "Expected one incoming and two outgoing flows",
        element,
      );
  } else if (node.kind === "xor" || node.kind === "and") {
    if (inputs < 1 || outputs < 1 || (inputs > 1 && outputs > 1))
      error(
        issues,
        "invalid-gateway-degree",
        "A gateway must have input and output; split and join roles are separate",
        element,
      );
    const direction = attr(element, "gatewayDirection");
    if (
      direction !== undefined &&
      direction !== "Unspecified" &&
      !(direction === "Diverging" && inputs === 1) &&
      !(direction === "Converging" && outputs === 1)
    )
      error(
        issues,
        "invalid-gateway-direction",
        "Gateway direction disagrees with the supported split or join structure",
        element,
      );
  } else if (node.kind === "boundaryTimer" || node.kind === "boundaryError") {
    if (inputs !== 0 || outputs !== 1)
      error(
        issues,
        node.kind === "boundaryTimer"
          ? "invalid-timer-degree"
          : "invalid-error-event-degree",
        "A Boundary Event requires no incoming flow and one outgoing flow",
        element,
      );
  } else if (inputs !== 1 || outputs !== 1) {
    error(
      issues,
      node.kind === "subProcess"
        ? "invalid-subprocess-degree"
        : "invalid-task-degree",
      "An activity requires one incoming and one outgoing flow",
      element,
    );
  }

  const branching = node.kind === "xor" && outputs > 1;
  const defaultId = node.kind === "xor" ? node.defaultFlowId : undefined;
  if (
    defaultId !== undefined &&
    (!branching || !outgoing.some(({ flow }) => flow.id === defaultId))
  )
    error(
      issues,
      "invalid-default",
      "The default must be an outgoing flow of an XOR split",
      element,
    );

  for (const next of outgoing) {
    const hasCondition = next.flow.condition !== undefined;
    if (branching && next.flow.id !== defaultId && !hasCondition)
      error(
        issues,
        "missing-xor-condition",
        "Non-default XOR split flow requires a condition",
        next.element,
      );
    if ((!branching || next.flow.id === defaultId) && hasCondition)
      error(
        issues,
        "unsupported-flow-condition",
        "Conditions are supported only on non-default XOR split flows",
        next.element,
      );
  }
  if (
    branching &&
    order &&
    order.filter((id) => id !== defaultId).join(" ") !==
      outgoing
        .map(({ flow }) => flow.id)
        .filter((id) => id !== defaultId)
        .join(" ")
  )
    error(
      issues,
      "ambiguous-xor-order",
      "XOR outgoing references and definitions disagree about condition order",
      element,
    );
}

function inspectGraph(
  process: Element,
  nodes: readonly LocatedNode[],
  flows: readonly LocatedFlow[],
  context: ReadNodeContext,
): boolean {
  const { issues } = context;
  const ids = new Map(nodes.map((entry) => [entry.node.id, entry]));
  const starts = nodes.filter(
    ({ node }) => node.kind === "start" || node.kind === "messageStart",
  );
  if (
    starts.length === 0 ||
    starts.filter(({ node }) => node.kind === "start").length > 1
  )
    error(
      issues,
      "invalid-start-count",
      "Expected at least one Start Event and at most one None Start Event",
      process,
    );
  if (
    !nodes.some(
      ({ node }) =>
        node.kind === "end" ||
        node.kind === "terminateEnd" ||
        node.kind === "errorEnd",
    )
  )
    error(
      issues,
      "missing-end",
      "Each executable scope requires an End Event",
      process,
    );
  const messageStarts = new Set<string>();
  for (const { node, element } of starts) {
    if (node.kind !== "messageStart") continue;
    const { id } = node.message.type;
    if (messageStarts.has(id))
      error(
        issues,
        "duplicate-message-start",
        `The process already starts on ${id}`,
        element,
      );
    messageStarts.add(id);
  }
  const edges = new Set<string>();
  const incoming = new Map<string, LocatedFlow[]>();
  const outgoing = new Map<string, LocatedFlow[]>();
  for (const entry of flows) {
    const { source, target } = entry.flow;
    if (!ids.has(source) || !ids.has(target)) {
      error(
        issues,
        "invalid-flow-reference",
        "Sequence Flow must connect supported nodes within the same scope",
        entry.element,
      );
      continue;
    }
    const edge = `${source} ${target}`;
    if (edges.has(edge))
      error(
        issues,
        "duplicate-flow-edge",
        "Duplicate Sequence Flow between the same endpoints",
        entry.element,
      );
    edges.add(edge);
    const inputs = incoming.get(target) ?? [];
    inputs.push(entry);
    incoming.set(target, inputs);
    const outputs = outgoing.get(source) ?? [];
    outputs.push(entry);
    outgoing.set(source, outputs);
  }
  const timedTasks = new Set<string>();
  const errorHandlers = new Map<string, Set<string>>();
  for (const entry of nodes) {
    const { id } = entry.node;
    if (entry.node.kind === "boundaryTimer") {
      const task = ids.get(entry.node.attachedTo)?.node;
      if (
        task?.kind !== "userTask" &&
        task?.kind !== "subProcess" &&
        task?.kind !== "callActivity"
      )
        error(
          issues,
          "invalid-timer-attachment",
          "A Boundary Timer must attach to a User Task, embedded Sub-Process or Call Activity within the same scope",
          entry.element,
        );
      else if (entry.node.interrupting === false && task.kind !== "userTask")
        error(
          issues,
          "invalid-timer-attachment",
          "A non-interrupting Boundary Timer must attach to a User Task",
          entry.element,
        );
      else if (task.kind === "userTask" && task.loop !== undefined)
        error(
          issues,
          "unsupported-timer-activity-loop",
          "A Boundary Timer and Standard Loop Characteristics cannot share a task",
          entry.element,
        );
      else if (task.kind === "userTask" && task.multiInstance !== undefined)
        error(
          issues,
          "unsupported-timer-multi-instance",
          "A Boundary Timer cannot attach to a parallel Multi-Instance User Task",
          entry.element,
        );
      else if (timedTasks.has(task.id))
        error(
          issues,
          "duplicate-boundary-timer",
          "An activity supports only one Boundary Timer",
          entry.element,
        );
      else timedTasks.add(task.id);
    }
    if (entry.node.kind === "boundaryError") {
      const { attachedTo, errorCode } = entry.node;
      const activity = ids.get(attachedTo)?.node;
      const codes = errorHandlers.get(attachedTo) ?? new Set<string>();
      if (activity?.kind !== "callActivity" && activity?.kind !== "serviceTask")
        error(
          issues,
          "invalid-error-attachment",
          "An Error Boundary Event must attach to a Call Activity or Service Task in the same scope",
          entry.element,
        );
      else if (
        activity.kind === "serviceTask" &&
        !activity.operation?.errorCodes.includes(errorCode)
      )
        error(
          issues,
          "undeclared-service-error",
          `Service Task Operation must declare the Error code ${errorCode}`,
          entry.element,
        );
      else if (codes.has(errorCode))
        error(
          issues,
          "duplicate-error-handler",
          `More than one Error Boundary Event catches ${errorCode} on ${attachedTo}`,
          entry.element,
        );
      codes.add(errorCode);
      errorHandlers.set(attachedTo, codes);
    }
    if (entry.node.kind === "eventBasedGateway") {
      const targets = (outgoing.get(id) ?? []).map(({ flow }) => ({
        node: ids.get(flow.target)?.node,
        incoming: incoming.get(flow.target)?.length,
      }));
      if (
        targets.some(({ incoming }) => incoming !== 1) ||
        !targets.some(({ node }) => node?.kind === "messageCatch") ||
        !targets.some(({ node }) => node?.kind === "intermediateTimer")
      )
        error(
          issues,
          "invalid-event-gateway",
          "Expected one Message Catch Event and one Timer Catch Event with no other incoming flows",
          entry.element,
        );
    }
    checkNodeFlows(
      entry,
      incoming.get(id) ?? [],
      outgoing.get(id) ?? [],
      context,
    );
  }
  if (issues.length !== 0) return false;
  return validateGraph(
    nodes.map(({ node }) => node),
    flows.map(({ flow }) => flow),
    context.fields,
    starts.map(({ node }) => node.id),
    (code, message, id) =>
      error(
        issues,
        code,
        message,
        id === undefined ? process : (context.locations.get(id) ?? process),
      ),
  );
}

function collectCapabilities(
  required: Set<BpmnCapability>,
  nodes: readonly BpmnNode[],
  flows: readonly BpmnFlow[],
  hasFields: boolean,
  hasGraphLoops: boolean,
): void {
  if (hasFields) required.add("typed-data");
  if (hasGraphLoops) required.add("graph-loop");
  if (flows.some((flow) => flow.condition)) required.add("expressions");
  for (const node of nodes) {
    if (node.kind === "xor" || node.kind === "and") required.add(node.kind);
    if (node.kind === "userTask") {
      required.add("user-task");
      if (node.multiInstance !== undefined) {
        required.add(
          node.multiInstance.sequential
            ? "sequential-multi-instance"
            : "parallel-multi-instance",
        );
        if (node.multiInstance.resourceId !== undefined)
          required.add("multi-instance-fixed-role");
        else required.add("expressions");
        if (node.multiInstance.completionCondition !== undefined) {
          required.add("multi-instance-completion-condition");
          required.add("expressions");
        }
      }
      if (node.recipientField !== undefined)
        required.add("personal-assignment");
    }
    if (node.kind === "serviceTask") {
      required.add("service-task");
      if (node.operation !== undefined) required.add("service-operation");
      if (node.connector?.httpFaultRules !== undefined)
        required.add("http-service-fault");
    }
    if (node.kind === "messageStart") required.add("message-start");
    if (node.kind === "eventBasedGateway") required.add("message-or-timer");
    if (node.kind === "sendTask" || node.kind === "messageCatch")
      required.add("correlated-messages");
    if (node.kind === "businessRuleTask") required.add("business-rule-task");
    if (node.kind === "terminateEnd") required.add("terminate-end");
    if (node.kind === "errorEnd" || node.kind === "boundaryError")
      required.add("bpmn-error");
    if (node.kind === "boundaryTimer" || node.kind === "intermediateTimer") {
      required.add(
        node.kind === "boundaryTimer" ? "boundary-timer" : "intermediate-timer",
      );
      if (node.kind === "boundaryTimer" && node.interrupting === false)
        required.add("non-interrupting-boundary-timer");
      if (
        node.kind === "boundaryTimer" &&
        nodes.some(
          (attached) =>
            attached.id === node.attachedTo &&
            (attached.kind === "subProcess" ||
              attached.kind === "callActivity"),
        )
      )
        required.add("subprocess-boundary-timer");
      required.add("expressions");
    }
    if (
      (node.kind === "userTask" || node.kind === "serviceTask") &&
      node.loop
    ) {
      required.add("activity-loop");
      required.add("expressions");
    }
  }
}

function readScope(
  process: Element,
  parent: ReadNodeContext,
  interfaceFields: BpmnScope["fields"] = {},
): BpmnScope {
  const fields = { ...readFields(process, parent), ...interfaceFields };
  const context = { ...parent, fields: { ...parent.fields, ...fields } };
  const nodes = children(process).flatMap((element) => {
    if (
      element.namespaceURI !== BPMN_NAMESPACE ||
      !vertexElements.includes(element.localName ?? "")
    )
      return [];
    const read = readNode(element, context);
    return read ? [read] : [];
  });
  const flows = named(process, "sequenceFlow").flatMap((element) => {
    const read = readFlow(element, context);
    return read ? [read] : [];
  });
  const hasGraphLoops = inspectGraph(process, nodes, flows, context);
  const parsedNodes = nodes.map(({ node }) => node);
  const parsedFlows = flows.map(({ flow }) => flow);
  collectCapabilities(
    parent.capabilities,
    parsedNodes,
    parsedFlows,
    Object.keys(fields).length > 0,
    hasGraphLoops,
  );
  return { nodes: parsedNodes, flows: parsedFlows, fields };
}

function readDefinition(
  root: Element,
  issues: BpmnDiagnostic[],
):
  | {
      targetNamespace: string;
      processId: string;
      process: Element;
    }
  | undefined {
  if (!bpmn(root, "definitions")) {
    error(
      issues,
      "invalid-bpmn-root",
      "Expected BPMN Definitions in the BPMN model namespace",
      root,
    );
    return;
  }
  checkAttributes(
    root,
    [
      "id",
      "name",
      "targetNamespace",
      "expressionLanguage",
      "typeLanguage",
      "exporter",
      "exporterVersion",
    ],
    issues,
  );
  for (const element of children(root)) {
    if (
      element.namespaceURI === BPMN_DI_NAMESPACE &&
      element.localName === "BPMNDiagram"
    )
      continue;
    if (
      element.namespaceURI === BPMN_NAMESPACE &&
      [
        "process",
        "itemDefinition",
        "message",
        "collaboration",
        "correlationProperty",
        "import",
        "resource",
        "documentation",
        "category",
        "error",
        "interface",
      ].includes(element.localName ?? "")
    )
      continue;
    error(
      issues,
      "unsupported-definition",
      `Unsupported BPMN definition ${element.nodeName}`,
      element,
    );
  }
  const targetNamespace = required(root, "targetNamespace", issues);
  const typeLanguage = attr(root, "typeLanguage");
  if (typeLanguage !== undefined && typeLanguage !== XSD_NAMESPACE)
    error(
      issues,
      "unsupported-type-language",
      "The profile uses XML Schema scalar types",
      root,
    );
  const executable = named(root, "process").filter((element) => {
    const value = attr(element, "isExecutable");
    if (value === "true" || value === "1") return true;
    if (value !== undefined && value !== "false" && value !== "0")
      error(
        issues,
        "invalid-attribute",
        "Expected an XML boolean for isExecutable",
        element,
      );
    return false;
  });
  const process = executable[0];
  if (executable.length !== 1 || !process) {
    error(
      issues,
      "invalid-process-count",
      "Expected exactly one executable BPMN process",
      root,
    );
    return;
  }
  checkAttributes(process, ["id", "name", "isExecutable"], issues);
  checkChildren(process, [...scopeElements, "ioSpecification"], issues);
  const processId = required(process, "id", issues);
  return targetNamespace === undefined || processId === undefined
    ? undefined
    : { targetNamespace, processId, process };
}

function readResources(
  root: Element,
  context: Pick<ReadContext, "namespace" | "itemTypes" | "issues">,
): {
  resources: BpmnModel["resources"];
  resourceParameters: ReadonlyMap<string, string>;
} {
  const { namespace, itemTypes, issues } = context;
  const resourceParameters = new Map<string, string>();
  const resources = named(root, "resource").flatMap((element) => {
    checkAttributes(element, ["id", "name"], issues);
    checkChildren(element, ["documentation", "resourceParameter"], issues);
    const id = required(element, "id", issues);
    const name = attr(element, "name");
    const parameters = named(element, "resourceParameter");
    const parameter = parameters[0];
    if (parameters.length > 0 && parameter !== undefined) {
      checkAttributes(parameter, ["id", "name", "type", "isRequired"], issues);
      checkChildren(parameter, ["documentation"], issues);
      xmlBoolean(parameter, "isRequired", issues);
      const parameterId = required(parameter, "id", issues);
      const reference = attr(parameter, "type") ?? "";
      const type = qname(
        reference,
        parameter,
        parameter.lookupNamespaceURI(null),
      );
      const localType = localRef(reference, parameter, namespace);
      if (
        parameters.length !== 1 ||
        ((type?.namespace !== XSD_NAMESPACE || type.local !== "string") &&
          (localType === undefined || itemTypes.get(localType) !== "string"))
      ) {
        error(
          issues,
          "invalid-resource-parameter",
          "A parameterized Resource requires one string parameter",
          element,
        );
      } else if (id !== undefined && parameterId !== undefined) {
        resourceParameters.set(id, parameterId);
      }
    }
    return id === undefined
      ? []
      : [{ id, ...(name === undefined ? {} : { name }) }];
  });
  return { resources, resourceParameters };
}

export function importBpmn(
  xml: string,
  options: BpmnImportOptions = {},
): BpmnImportResult {
  const issues: BpmnDiagnostic[] = [];
  const root = parseDocument(xml, issues);
  if (!root) return { status: "invalid", diagnostics: issues };
  const locations = checkIds(root, issues);
  const definition = readDefinition(root, issues);
  if (!definition || issues.length > 0)
    return { status: "invalid", diagnostics: issues };

  const { targetNamespace, processId, process } = definition;
  const messages = readMessages(
    root,
    targetNamespace,
    locations,
    options.schemaFiles ?? {},
    issues,
  );
  const itemTypes = readItemTypes(
    root,
    issues,
    new Set([...messages.values()].map(({ itemId }) => itemId)),
  );
  const contextBase = { issues, namespace: targetNamespace, itemTypes };
  const { resources, resourceParameters } = readResources(root, contextBase);
  const required = new Set<BpmnCapability>(["sequence"]);
  const errors = new Map(
    named(root, "error").flatMap((element) => {
      checkAttributes(
        element,
        ["id", "name", "errorCode", "structureRef"],
        issues,
      );
      checkChildren(element, ["documentation"], issues);
      const id = attr(element, "id");
      return id === undefined ? [] : [[id, element]];
    }),
  );
  const context: ReadNodeContext = {
    ...contextBase,
    fields: {},
    locations,
    imports: named(root, "import"),
    messages,
    errors,
    operations: readOperations(root, {
      issues,
      namespace: targetNamespace,
      messages,
      errors,
    }),
    capabilities: required,
    scriptEvaluators: options.scriptEvaluators ?? [],
    resourceIds: new Set(resources.map(({ id }) => id)),
    resourceParameters,
    language: attr(root, "expressionLanguage"),
  };
  for (const entry of context.imports) {
    checkAttributes(entry, ["namespace", "location", "importType"], issues);
    checkChildren(entry, [], issues);
  }
  let processInterface: BpmnProcessInterface | undefined;
  if (named(process, "ioSpecification").length > 0) {
    const { inputPorts, outputPorts } = readPortSpecification(
      process,
      context,
      true,
    );
    processInterface = {
      inputs: [...inputPorts.values()],
      outputs: [...outputPorts.values()],
    };
  }
  const scope = readScope(
    process,
    context,
    Object.fromEntries(
      [
        ...(processInterface?.inputs ?? []),
        ...(processInterface?.outputs ?? []),
      ].map(({ id, kind }) => [id, kind]),
    ),
  );
  if (issues.length > 0) return { status: "invalid", diagnostics: issues };
  const messageExchanges = readMessageExchanges(
    root,
    scope,
    processId,
    locations,
    context,
  );
  const capabilities = [...required].sort();
  if (options.availableCapabilities) {
    for (const capability of capabilities) {
      if (options.availableCapabilities.has(capability)) continue;
      const elements = [...bpmnNodes(scope)]
        .filter((node) => nodeUsesCapability(node, capability))
        .map(({ id }) => locations.get(id));
      for (const element of elements.length === 0 ? [process] : elements)
        error(
          issues,
          "missing-capability",
          `Configured runtime lacks ${capability}`,
          element,
        );
    }
  }
  if (issues.length > 0) return { status: "invalid", diagnostics: issues };
  return {
    status: "valid",
    model: {
      processId,
      targetNamespace,
      originalXml: xml,
      ...(messageExchanges.length === 0 ? {} : { messageExchanges }),
      ...(messages.size === 0
        ? {}
        : { messages: [...messages.values()].map(({ contract }) => contract) }),
      ...(options.schemaFiles === undefined
        ? {}
        : { schemaFiles: { ...options.schemaFiles } }),
      hasDiagram: children(root).some(
        (element) =>
          element.namespaceURI === BPMN_DI_NAMESPACE &&
          element.localName === "BPMNDiagram",
      ),
      ...scope,
      ...(processInterface === undefined ? {} : { processInterface }),
      resources,
      requiredCapabilities: capabilities,
    },
    diagnostics: [],
  };
}

/** Display labels from the source associated with an already imported model. */
export function bpmnNames(model: BpmnModel): ReadonlyMap<string, string> {
  const issues: BpmnDiagnostic[] = [];
  const root = parseDocument(model.originalXml, issues);
  const names = new Map<string, string>();
  if (root === undefined) return names;
  for (const [id, element] of checkIds(root, issues)) {
    if (element.namespaceURI !== BPMN_NAMESPACE) continue;
    const name = attr(element, "name")?.trim();
    if (name) names.set(id, name);
  }
  return names;
}
