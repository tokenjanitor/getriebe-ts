import { compileExpression, EXPRESSION_LANGUAGE } from "@getriebe/expressions";
import type { ScalarKind, ValueKind } from "@getriebe/process-values";
import type {
  BpmnActivityLoop,
  BpmnDataInput,
  BpmnDataOutput,
  BpmnDiagnostic,
  BpmnExpression,
  BpmnProcessPort,
} from "./model.js";
import {
  attr,
  BPMN_NAMESPACE,
  checkAttributes,
  checkChildren,
  children,
  type Element,
  error,
  named,
  qname,
  XSD_NAMESPACE,
  XSI_NAMESPACE,
} from "./xml.js";

const XPATH = "http://www.w3.org/1999/XPath";

export interface ReadContext {
  readonly issues: BpmnDiagnostic[];
  readonly namespace: string;
  readonly language: string | undefined;
  readonly itemTypes: ReadonlyMap<string, ValueKind>;
  readonly fields: Readonly<Record<string, ValueKind>>;
  readonly resourceIds: ReadonlySet<string>;
  readonly resourceParameters: ReadonlyMap<string, string>;
}

export function isScalarKind(type: string): type is ScalarKind {
  return (
    type === "long" ||
    type === "decimal" ||
    type === "boolean" ||
    type === "string"
  );
}

export function localRef(
  value: string,
  element: Element,
  namespace: string,
): string | undefined {
  const reference = qname(value, element, namespace);
  return reference?.namespace === namespace ? reference.local : undefined;
}

export function required(
  element: Element,
  name: string,
  issues: BpmnDiagnostic[],
): string | undefined {
  const value = attr(element, name);
  if (value !== undefined && value.trim() !== "") return value;
  error(
    issues,
    "missing-attribute",
    `Expected ${name} on ${element.localName}`,
    element,
  );
  return;
}

export function xmlBoolean(
  node: Element,
  name: string,
  issues: BpmnDiagnostic[],
): boolean {
  const value = attr(node, name);
  if (value === "true" || value === "1") return true;
  if (value !== undefined && value !== "false" && value !== "0")
    error(
      issues,
      "invalid-attribute",
      `Expected an XML boolean for ${name}`,
      node,
    );
  return false;
}

export function readItemTypes(
  definitions: Element,
  issues: BpmnDiagnostic[],
  structuredItems: ReadonlySet<string>,
): ReadonlyMap<string, ValueKind> {
  const types = new Map<string, ValueKind>();
  for (const item of named(definitions, "itemDefinition")) {
    checkAttributes(
      item,
      ["id", "structureRef", "itemKind", "isCollection"],
      issues,
    );
    checkChildren(item, ["documentation"], issues);
    const id = required(item, "id", issues);
    const ref = required(item, "structureRef", issues);
    const type =
      ref === undefined
        ? undefined
        : qname(ref, item, item.lookupNamespaceURI(null));
    const itemKind = attr(item, "itemKind");
    if (id !== undefined && structuredItems.has(id)) continue;
    const collection = xmlBoolean(item, "isCollection", issues);
    if (
      type?.namespace !== XSD_NAMESPACE ||
      !isScalarKind(type.local) ||
      (collection && type.local !== "string" && type.local !== "boolean") ||
      (itemKind !== undefined && itemKind !== "Information")
    ) {
      error(
        issues,
        "unsupported-data-type",
        "Expected a supported XML Schema scalar or a string or boolean collection",
        item,
      );
      continue;
    }
    if (id !== undefined) {
      const kind = collection
        ? type.local === "string"
          ? "string-list"
          : "boolean-list"
        : type.local;
      types.set(id, kind);
    }
  }
  return types;
}

export function fieldType(
  element: Element,
  context: Pick<ReadContext, "namespace" | "itemTypes" | "issues">,
): ValueKind | undefined {
  const ref = required(element, "itemSubjectRef", context.issues);
  const id =
    ref === undefined ? undefined : localRef(ref, element, context.namespace);
  const type = id === undefined ? undefined : context.itemTypes.get(id);
  if (type === undefined)
    error(
      context.issues,
      "unsupported-data-type",
      "Expected a local ItemDefinition reference",
      element,
    );
  if (attr(element, "isCollection") !== undefined) {
    const collection = xmlBoolean(element, "isCollection", context.issues);
    if (collection !== (type === "string-list" || type === "boolean-list")) {
      error(
        context.issues,
        "unsupported-data-type",
        "Collection flag must agree with the ItemDefinition",
        element,
      );
      return;
    }
  }
  return type;
}

export function readFields(
  process: Element,
  context: Pick<ReadContext, "namespace" | "itemTypes" | "issues">,
): Readonly<Record<string, ValueKind>> {
  const fields = new Map<string, ValueKind>();
  for (const node of children(process)) {
    if (
      node.namespaceURI !== BPMN_NAMESPACE ||
      (node.localName !== "dataObject" && node.localName !== "property")
    )
      continue;
    checkAttributes(
      node,
      ["id", "name", "itemSubjectRef", "isCollection"],
      context.issues,
    );
    checkChildren(node, ["documentation"], context.issues);
    const id = required(node, "id", context.issues);
    const type = fieldType(node, context);
    if (id !== undefined && type !== undefined) fields.set(id, type);
  }
  return Object.fromEntries(fields);
}

export function readExpressionSource(
  element: Element,
  context: ReadContext,
  diagnosticElement = element,
): BpmnExpression | undefined {
  checkAttributes(element, ["id", "language"], context.issues, [
    { namespace: XSI_NAMESPACE, local: "type" },
  ]);
  checkChildren(element, [], context.issues);
  const type = element.getAttributeNS(XSI_NAMESPACE, "type");
  if (type !== null) {
    const resolved = qname(type, element, element.lookupNamespaceURI(null));
    if (
      resolved?.namespace !== BPMN_NAMESPACE ||
      resolved.local !== "tFormalExpression"
    ) {
      error(
        context.issues,
        "unsupported-expression-type",
        "Expected a BPMN FormalExpression",
        diagnosticElement,
      );
      return;
    }
  }
  const source = element.textContent ?? "";
  const language = attr(element, "language") ?? context.language ?? XPATH;
  if (language !== EXPRESSION_LANGUAGE) {
    error(
      context.issues,
      "unsupported-expression-language",
      `Unsupported expression language: ${language}`,
      diagnosticElement,
    );
    return;
  }
  return { source, language };
}

export function readExpression(
  element: Element,
  context: ReadContext,
  expectedKind: ValueKind,
  diagnosticElement = element,
): BpmnExpression | undefined {
  const expression = readExpressionSource(element, context, diagnosticElement);
  if (expression === undefined) return;
  try {
    compileExpression({
      ...expression,
      expectedKind,
      fields: context.fields,
    });
    return expression;
  } catch (problem) {
    error(
      context.issues,
      "invalid-expression",
      problem instanceof Error
        ? problem.message
        : "Expression could not be compiled",
      diagnosticElement,
    );
    return;
  }
}

export function readActivityLoop(
  element: Element,
  context: ReadContext,
): BpmnActivityLoop | undefined {
  const loops = named(element, "standardLoopCharacteristics");
  if (loops.length === 0) return;
  const loop = loops[0];
  if (!loop || loops.length !== 1) {
    error(
      context.issues,
      "unsupported-activity-loop",
      "An activity may have one Standard Loop",
      element,
    );
    return;
  }
  checkAttributes(loop, ["id", "testBefore", "loopMaximum"], context.issues);
  checkChildren(loop, ["loopCondition", "documentation"], context.issues);
  const testBefore = xmlBoolean(loop, "testBefore", context.issues);
  const limit = attr(loop, "loopMaximum");
  const maximum = limit === undefined ? undefined : Number(limit);
  if (
    limit !== undefined &&
    (!/^[+]?[0-9]+$/.test(limit.trim()) ||
      maximum === undefined ||
      !Number.isSafeInteger(maximum) ||
      maximum < 1)
  ) {
    error(
      context.issues,
      "invalid-loop-maximum",
      "Expected a positive safe integer loop maximum",
      loop,
    );
    return;
  }
  const conditions = named(loop, "loopCondition");
  const condition = conditions[0];
  if (conditions.length !== 1 || !condition) {
    error(
      context.issues,
      "missing-loop-condition",
      "A Standard Loop requires one condition",
      loop,
    );
    return;
  }
  const expression = readExpression(condition, context, "boolean");
  return (
    expression && {
      testBefore,
      ...(maximum === undefined ? {} : { maximum }),
      condition: expression,
    }
  );
}

export function readResource(
  element: Element,
  context: ReadContext,
  parameterized = false,
): string | undefined {
  const owners = named(element, "potentialOwner");
  if (owners.length === 0) return;
  const owner = owners[0];
  if (owners.length !== 1 || !owner) {
    error(
      context.issues,
      "invalid-potential-owner",
      "A User Task requires exactly one Potential Owner",
      element,
    );
    return;
  }
  checkAttributes(owner, ["id", "name"], context.issues);
  checkChildren(
    owner,
    [
      "resourceRef",
      "documentation",
      ...(parameterized ? ["resourceParameterBinding"] : []),
    ],
    context.issues,
  );
  const references = named(owner, "resourceRef");
  const reference = references[0];
  if (references.length !== 1 || !reference) {
    error(
      context.issues,
      "invalid-resource-reference",
      "Expected one model-local Resource reference",
      owner,
    );
    return;
  }
  checkAttributes(reference, [], context.issues);
  checkChildren(reference, [], context.issues);
  const id = localRef(
    reference.textContent ?? "",
    reference,
    context.namespace,
  );
  if (id === undefined || !context.resourceIds.has(id)) {
    error(
      context.issues,
      "invalid-resource-reference",
      "Potential Owner must reference a Resource in this document",
      reference,
    );
    return;
  }
  if (!parameterized && context.resourceParameters.has(id)) {
    error(
      context.issues,
      "invalid-resource-reference",
      "A parameterized Resource requires a parallel Multi-Instance binding",
      reference,
    );
    return;
  }
  return id;
}

export function readRecipientField(
  element: Element,
  context: ReadContext,
): string | undefined {
  const performers = named(element, "humanPerformer");
  if (performers.length === 0) return;
  const performer = performers[0];
  if (performers.length !== 1 || !performer) {
    error(
      context.issues,
      "invalid-human-performer",
      "Expected at most one Human Performer",
      element,
    );
    return;
  }
  checkAttributes(performer, ["id", "name"], context.issues);
  checkChildren(
    performer,
    ["resourceAssignmentExpression", "documentation"],
    context.issues,
  );
  const assignments = named(performer, "resourceAssignmentExpression");
  const assignment = assignments[0];
  if (assignments.length !== 1 || !assignment) {
    error(
      context.issues,
      "invalid-human-performer",
      "Expected one Resource Assignment Expression",
      performer,
    );
    return;
  }
  checkAttributes(assignment, ["id"], context.issues);
  checkChildren(
    assignment,
    ["expression", "formalExpression", "documentation"],
    context.issues,
  );
  const expressions = children(assignment).filter(
    (child) =>
      child.namespaceURI === BPMN_NAMESPACE &&
      (child.localName === "expression" ||
        child.localName === "formalExpression"),
  );
  const expression = expressions[0];
  if (expressions.length !== 1 || !expression) {
    error(
      context.issues,
      "invalid-human-performer",
      "Expected one Formal Expression",
      assignment,
    );
    return;
  }
  if (
    expression.localName === "expression" &&
    expression.getAttributeNS(XSI_NAMESPACE, "type") === null
  ) {
    error(
      context.issues,
      "invalid-human-performer",
      "An expression element must declare FormalExpression type",
      expression,
    );
    return;
  }
  const read = readExpression(expression, context, "string");
  if (read === undefined) return;
  const field = read.source.trim();
  if (
    !Object.hasOwn(context.fields, field) ||
    context.fields[field] !== "string"
  ) {
    error(
      context.issues,
      "invalid-human-performer",
      "The recipient must reference one declared string process field",
      expression,
    );
    return;
  }
  return field;
}

function readPorts(
  io: Element | undefined,
  direction: "input" | "output",
  context: ReadContext,
  explicitNames: boolean,
): Map<string, BpmnProcessPort> {
  const ports = new Map<string, BpmnProcessPort>();
  if (!io) return ports;
  const names = new Set<string>();
  const portName = direction === "input" ? "dataInput" : "dataOutput";
  for (const node of named(io, portName)) {
    checkAttributes(
      node,
      ["id", "name", "itemSubjectRef", "isCollection"],
      context.issues,
    );
    checkChildren(node, ["documentation"], context.issues);
    const id = required(node, "id", context.issues);
    const kind = fieldType(node, context);
    const name = explicitNames
      ? required(node, "name", context.issues)
      : (attr(node, "name") ?? id);
    if (!name || names.has(name)) {
      error(
        context.issues,
        "invalid-task-port",
        "Expected a uniquely named task port",
        node,
      );
    } else if (id && kind) {
      ports.set(id, { id, name, kind });
      names.add(name);
    }
  }
  const setName = direction === "input" ? "inputSet" : "outputSet";
  const refName = direction === "input" ? "dataInputRefs" : "dataOutputRefs";
  const sets = named(io, setName);
  const set = sets[0];
  if (sets.length !== 1 || !set) {
    error(
      context.issues,
      "invalid-task-io-set",
      `Expected exactly one ${setName}`,
      io,
    );
    return ports;
  }
  checkAttributes(set, ["id", "name"], context.issues);
  checkChildren(set, [refName, "documentation"], context.issues);
  const seen = new Set<string>();
  for (const reference of named(set, refName)) {
    checkAttributes(reference, [], context.issues);
    checkChildren(reference, [], context.issues);
    const id = localRef(
      reference.textContent ?? "",
      reference,
      context.namespace,
    );
    if (id === undefined || !ports.has(id) || seen.has(id)) {
      error(
        context.issues,
        "invalid-task-io-set",
        `Set must reference each ${portName} once`,
        reference,
      );
    } else seen.add(id);
  }
  if (seen.size !== ports.size)
    error(
      context.issues,
      "invalid-task-io-set",
      `Set must reference every ${portName}`,
      set,
    );
  return ports;
}

function association(
  element: Element,
  context: ReadContext,
): { source: string; target: string } | undefined {
  checkAttributes(element, ["id"], context.issues);
  checkChildren(
    element,
    ["sourceRef", "targetRef", "documentation"],
    context.issues,
  );
  const sources = named(element, "sourceRef");
  const targets = named(element, "targetRef");
  const sourceNode = sources[0];
  const targetNode = targets[0];
  if (
    sources.length !== 1 ||
    targets.length !== 1 ||
    !sourceNode ||
    !targetNode
  ) {
    error(
      context.issues,
      "invalid-data-association",
      "Expected one source and one target in a direct data association",
      element,
    );
    return;
  }
  for (const reference of [sourceNode, targetNode]) {
    checkAttributes(reference, [], context.issues);
    checkChildren(reference, [], context.issues);
  }
  const source = localRef(
    sourceNode.textContent ?? "",
    sourceNode,
    context.namespace,
  );
  const target = localRef(
    targetNode.textContent ?? "",
    targetNode,
    context.namespace,
  );
  if (source === undefined || target === undefined) {
    error(
      context.issues,
      "invalid-data-association",
      "Data association edges must reference local data",
      element,
    );
    return;
  }
  return { source, target };
}

export function readPortSpecification(
  owner: Element,
  context: ReadContext,
  explicit: boolean,
) {
  const specifications = named(owner, "ioSpecification");
  const io = specifications[0];
  if (specifications.length > 1 || (explicit && io === undefined))
    error(
      context.issues,
      "invalid-task-io-set",
      explicit
        ? "Expected one I/O specification"
        : "A task may have one I/O specification",
      owner,
    );
  if (io) {
    checkAttributes(io, ["id"], context.issues);
    checkChildren(
      io,
      ["documentation", "dataInput", "dataOutput", "inputSet", "outputSet"],
      context.issues,
    );
  }
  return {
    inputPorts: readPorts(io, "input", context, explicit),
    outputPorts: readPorts(io, "output", context, explicit),
  };
}

export function readTaskData(
  task: Element,
  context: ReadContext,
  explicit = false,
) {
  const { inputPorts, outputPorts } = readPortSpecification(
    task,
    context,
    explicit,
  );
  const inputs: BpmnDataInput[] = [];
  const outputs: BpmnDataOutput[] = [];
  const seenInputs = new Set<string>();
  const seenOutputs = new Set<string>();
  const seenTargets = new Set<string>();
  for (const node of named(task, "dataInputAssociation")) {
    const pair = association(node, context);
    if (!pair) continue;
    const port = inputPorts.get(pair.target);
    const field = Object.hasOwn(context.fields, pair.source)
      ? context.fields[pair.source]
      : undefined;
    if (!port || port.kind !== field || seenInputs.has(port.id)) {
      error(
        context.issues,
        "invalid-data-association",
        "Input must map one field to an unmapped input port of the same type",
        node,
      );
      continue;
    }
    inputs.push({ name: port.name, kind: port.kind, source: pair.source });
    seenInputs.add(port.id);
  }
  for (const node of named(task, "dataOutputAssociation")) {
    const pair = association(node, context);
    if (!pair) continue;
    const port = outputPorts.get(pair.source);
    const field = Object.hasOwn(context.fields, pair.target)
      ? context.fields[pair.target]
      : undefined;
    if (
      !port ||
      port.kind !== field ||
      seenOutputs.has(port.id) ||
      seenTargets.has(pair.target)
    ) {
      error(
        context.issues,
        "invalid-data-association",
        "Output must map one unmapped output port to one distinct field of the same type",
        node,
      );
      continue;
    }
    outputs.push({ name: port.name, kind: port.kind, target: pair.target });
    seenOutputs.add(port.id);
    seenTargets.add(pair.target);
  }
  if (inputs.length !== inputPorts.size || outputs.length !== outputPorts.size)
    error(
      context.issues,
      "invalid-data-association",
      "Each task port needs a direct data association",
      task,
    );
  return { inputs, outputs, inputPorts, outputPorts };
}
