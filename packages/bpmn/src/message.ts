import type { MessageContract, MessageField } from "@getriebe/process-values";
import type {
  BpmnMessageCatch,
  BpmnMessageStart,
  BpmnSendTask,
} from "./model.js";
import {
  isScalarKind,
  localRef,
  type ReadContext,
  xmlBoolean,
} from "./profile.js";
import {
  attr,
  BPMN_NAMESPACE,
  checkAttributes,
  checkChildren,
  children,
  type Element,
  error,
  isId,
  named,
  parseDocument,
  qname,
  XSD_NAMESPACE,
  XSI_NAMESPACE,
} from "./xml.js";

const xpathLanguages = new Set([
  "http://www.w3.org/1999/XPath",
  "http://www.w3.org/TR/1999/REC-xpath-19991116",
]);
const maxSchemaFiles = 16;

export interface MessageDeclaration {
  readonly itemId: string;
  readonly contract: MessageContract;
}

type Issues = ReadContext["issues"];

function schemaElement(element: Element, name: string): boolean {
  return element.namespaceURI === XSD_NAMESPACE && element.localName === name;
}

function localLocation(location: string): boolean {
  return (
    /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.xsd$/u.test(location) &&
    location.split("/").every((segment) => segment !== "." && segment !== "..")
  );
}

function readSchemaTypes(
  imports: readonly Element[],
  schemaFiles: Readonly<Record<string, string>>,
  issues: Issues,
): ReadonlyMap<string, ReadonlyMap<string, Element>> {
  const types = new Map<string, ReadonlyMap<string, Element>>();
  const declared = imports.filter(
    (entry) => attr(entry, "importType") === XSD_NAMESPACE,
  );
  if (declared.length > maxSchemaFiles) {
    error(
      issues,
      "message-schema-limit",
      `At most ${maxSchemaFiles} XSD imports are supported`,
      declared[maxSchemaFiles],
    );
    return types;
  }
  for (const entry of declared) {
    const namespace = attr(entry, "namespace");
    const location = attr(entry, "location");
    if (!namespace || !location || !localLocation(location)) {
      error(
        issues,
        "invalid-message-import",
        "Expected an XSD namespace and a local relative .xsd location",
        entry,
      );
      continue;
    }
    if (types.has(namespace)) {
      error(
        issues,
        "duplicate-message-import",
        `More than one XSD import for ${namespace}`,
        entry,
      );
      continue;
    }
    const source = Object.hasOwn(schemaFiles, location)
      ? schemaFiles[location]
      : undefined;
    if (typeof source !== "string") {
      error(
        issues,
        "missing-message-schema",
        `Missing local XSD file ${location}`,
        entry,
      );
      continue;
    }
    const xmlIssues: Issues = [];
    const schema = parseDocument(source, xmlIssues);
    if (
      schema === undefined ||
      !schemaElement(schema, "schema") ||
      attr(schema, "targetNamespace") !== namespace ||
      children(schema).some(
        (child) =>
          !["annotation", "complexType", "element"].some((kind) =>
            schemaElement(child, kind),
          ),
      )
    ) {
      error(
        issues,
        "invalid-message-schema",
        `Expected a standalone XSD schema for ${namespace} in ${location}`,
        entry,
      );
      continue;
    }
    const typeNames = new Map<string, Element>();
    for (const type of children(schema).filter((child) =>
      schemaElement(child, "complexType"),
    )) {
      const name = attr(type, "name");
      if (!name || !isId(name) || typeNames.has(name)) {
        error(
          issues,
          "invalid-message-schema",
          `Expected distinct named complex types in ${location}`,
          entry,
        );
        continue;
      }
      typeNames.set(name, type);
    }
    types.set(namespace, typeNames);
  }
  return types;
}

function readMessageFields(
  type: Element,
  origin: Element,
  issues: Issues,
): MessageContract["fields"] | undefined {
  const report = (message: string) =>
    error(issues, "unsupported-message-schema", message, origin);
  const structuralChildren = (element: Element) =>
    children(element).filter((child) => !schemaElement(child, "annotation"));
  const content = structuralChildren(type);
  const sequence = content[0];
  if (
    content.length !== 1 ||
    sequence === undefined ||
    !schemaElement(sequence, "sequence")
  ) {
    report("Expected a flat sequence of XSD scalar fields");
    return;
  }
  const schemaIssues: Issues = [];
  checkAttributes(type, ["name"], schemaIssues);
  checkAttributes(sequence, [], schemaIssues);
  const fields = new Map<string, MessageField>();
  for (const field of structuralChildren(sequence)) {
    const name = attr(field, "name");
    const lexicalType = attr(field, "type");
    const scalar =
      lexicalType === undefined
        ? undefined
        : qname(lexicalType, field, field.lookupNamespaceURI(null));
    const min = attr(field, "minOccurs") ?? "1";
    const max = attr(field, "maxOccurs") ?? "1";
    checkAttributes(
      field,
      ["name", "type", "minOccurs", "maxOccurs"],
      schemaIssues,
    );
    if (
      !schemaElement(field, "element") ||
      !name ||
      !isId(name) ||
      fields.has(name) ||
      scalar?.namespace !== XSD_NAMESPACE ||
      !isScalarKind(scalar.local) ||
      (min !== "0" && min !== "1") ||
      max !== "1" ||
      structuralChildren(field).length > 0
    ) {
      report(
        "Expected distinct named string, boolean, long or decimal fields with minOccurs 0 or 1 and maxOccurs 1",
      );
      continue;
    }
    fields.set(name, { kind: scalar.local, required: min === "1" });
  }
  if (schemaIssues.length > 0)
    report(
      "The payload type and its fields may only use the supported XSD attributes",
    );
  return Object.fromEntries(fields);
}

export function readMessages(
  root: Element,
  namespace: string,
  locations: ReadonlyMap<string, Element>,
  schemaFiles: Readonly<Record<string, string>>,
  issues: Issues,
): ReadonlyMap<string, MessageDeclaration> {
  const schemas = readSchemaTypes(named(root, "import"), schemaFiles, issues);
  const messages = new Map<string, MessageDeclaration>();
  for (const message of named(root, "message")) {
    checkAttributes(message, ["id", "name", "itemRef"], issues);
    checkChildren(message, ["documentation"], issues);
    const id = attr(message, "id");
    if (
      id === undefined ||
      !isId(id) ||
      !/\.V[1-9][0-9]*$/u.test(id) ||
      id.indexOf(".V") === 0
    ) {
      error(
        issues,
        "invalid-message-id",
        "Expected a versioned BPMN Message ID such as PurchaseRequestSubmitted.V1",
        message,
      );
      continue;
    }
    const itemRef = attr(message, "itemRef");
    const itemId = itemRef && localRef(itemRef, message, namespace);
    const item = itemId ? locations.get(itemId) : undefined;
    const lexicalType = item && attr(item, "structureRef");
    const structure =
      item && lexicalType
        ? qname(lexicalType, item, item.lookupNamespaceURI(null))
        : undefined;
    const type = structure?.namespace
      ? schemas.get(structure.namespace)?.get(structure.local)
      : undefined;
    if (
      !item ||
      !itemId ||
      !named(root, "itemDefinition").includes(item) ||
      xmlBoolean(item, "isCollection", issues) ||
      ![undefined, "Information"].includes(attr(item, "itemKind")) ||
      !type
    ) {
      error(
        issues,
        "invalid-message-item",
        "Expected a local ItemDefinition referencing a complex type in a supplied XSD import",
        message,
      );
      continue;
    }
    const fields = readMessageFields(type, item, issues);
    if (fields !== undefined)
      messages.set(id, {
        itemId,
        contract: { type: { namespace, id }, fields },
      });
  }
  return messages;
}

export function formalMessageExpression(
  element: Element | undefined,
  context: Pick<ReadContext, "issues" | "language">,
  typed = false,
): string | undefined {
  if (element === undefined) return;
  checkAttributes(element, ["id", "language"], context.issues, [
    { namespace: XSI_NAMESPACE, local: "type" },
  ]);
  checkChildren(element, [], context.issues);
  const xsiType = element.getAttributeNS(XSI_NAMESPACE, "type");
  const type = xsiType
    ? qname(xsiType, element, element.lookupNamespaceURI(null))
    : undefined;
  const language = attr(element, "language") ?? context.language;
  if (
    ((!typed || xsiType !== null) &&
      (type?.local !== "tFormalExpression" ||
        type.namespace !== BPMN_NAMESPACE)) ||
    (language !== undefined && !xpathLanguages.has(language))
  )
    return;
  return element.textContent?.trim();
}

export function readMessageEvent<K extends "messageStart" | "messageCatch">(
  element: Element,
  id: string,
  context: ReadContext,
  messages: ReadonlyMap<string, MessageDeclaration>,
  kind: K,
):
  | (Omit<BpmnMessageStart | BpmnMessageCatch, "kind"> & { kind: K })
  | undefined {
  const { issues, namespace } = context;
  checkAttributes(
    element,
    [
      "id",
      "name",
      "parallelMultiple",
      ...(kind === "messageStart" ? ["isInterrupting"] : []),
    ],
    issues,
  );
  if (
    xmlBoolean(element, "parallelMultiple", issues) ||
    (attr(element, "isInterrupting") !== undefined &&
      !xmlBoolean(element, "isInterrupting", issues))
  )
    error(
      issues,
      "unsupported-message-event",
      "Expected one regular Message Event Definition",
      element,
    );
  checkChildren(
    element,
    [
      "incoming",
      "outgoing",
      "documentation",
      "dataOutput",
      "dataOutputAssociation",
      "outputSet",
      "messageEventDefinition",
    ],
    issues,
  );

  const definitions = named(element, "messageEventDefinition");
  const definition = definitions[0];
  if (definitions.length !== 1 || definition === undefined) {
    error(
      issues,
      "invalid-start-message",
      "Expected one Message Event Definition",
      element,
    );
    return;
  }
  checkAttributes(definition, ["id", "messageRef"], issues);
  checkChildren(definition, ["documentation"], issues);
  const messageRef = attr(definition, "messageRef");
  const messageId = messageRef && localRef(messageRef, definition, namespace);
  const message = messageId ? messages.get(messageId) : undefined;
  if (!message) {
    error(
      issues,
      "invalid-start-message",
      "Expected a local versioned Message reference",
      element,
    );
    return;
  }

  const outputs = named(element, "dataOutput");
  const port = outputs[0];
  const portId = port && attr(port, "id");
  const subject = port && attr(port, "itemSubjectRef");
  if (
    !port ||
    outputs.length !== 1 ||
    !portId ||
    !subject ||
    localRef(subject, port, namespace) !== message.itemId ||
    xmlBoolean(port, "isCollection", issues)
  ) {
    error(
      issues,
      "invalid-message-output",
      "Expected one Data Output with the Message ItemDefinition",
      element,
    );
    return;
  }
  checkAttributes(
    port,
    ["id", "name", "itemSubjectRef", "isCollection"],
    issues,
  );
  checkChildren(port, ["documentation"], issues);

  const sets = named(element, "outputSet");
  const set = sets[0];
  const references = set ? named(set, "dataOutputRefs") : [];
  if (
    !set ||
    sets.length !== 1 ||
    references.length !== 1 ||
    localRef(references[0]?.textContent ?? "", set, namespace) !== portId
  ) {
    error(
      issues,
      "invalid-message-output",
      "Expected one Output Set referencing the event Data Output",
      element,
    );
    return;
  }
  checkAttributes(set, ["id", "name"], issues);
  checkChildren(set, ["documentation", "dataOutputRefs"], issues);

  const bindings = messageAssignments(
    element,
    context,
    message,
    portId,
    "output",
  ).map(({ name, source }) => ({ field: name, target: source }));
  return { kind, id, message: message.contract, bindings };
}

export function messageAssignments(
  element: Element,
  context: ReadContext,
  message: MessageDeclaration,
  portId: string,
  direction: "input" | "output",
): {
  name: string;
  source: string;
  kind: BpmnSendTask["inputs"][number]["kind"];
}[] {
  const { issues, namespace, fields } = context;
  const inbound = direction === "input";
  const bindings: {
    name: string;
    source: string;
    kind: BpmnSendTask["inputs"][number]["kind"];
  }[] = [];
  const targets = new Set<string>();
  for (const association of named(
    element,
    inbound ? "dataInputAssociation" : "dataOutputAssociation",
  )) {
    checkAttributes(association, ["id"], issues);
    checkChildren(
      association,
      ["documentation", "sourceRef", "targetRef", "assignment"],
      issues,
    );
    const sources = named(association, "sourceRef");
    const destinations = named(association, "targetRef");
    const assignments = named(association, "assignment");
    const assignment = assignments[0];
    if (assignment !== undefined) {
      checkAttributes(assignment, ["id"], issues);
      checkChildren(assignment, ["documentation", "from", "to"], issues);
    }
    const from = assignment ? named(assignment, "from") : [];
    const to = assignment ? named(assignment, "to") : [];
    const expression = formalMessageExpression(
      inbound ? to[0] : from[0],
      context,
    );
    const prefix: string = `$${portId}/`;
    const field = expression?.startsWith(prefix)
      ? expression.slice(prefix.length)
      : undefined;
    const target = localRef(
      (inbound ? sources[0] : destinations[0])?.textContent ?? "",
      association,
      namespace,
    );
    const payloadField =
      field !== undefined && Object.hasOwn(message.contract.fields, field)
        ? message.contract.fields[field]
        : undefined;
    const bindingKey = inbound ? field : target;
    if (
      sources.length !== 1 ||
      destinations.length !== 1 ||
      localRef(
        (inbound ? destinations[0] : sources[0])?.textContent ?? "",
        association,
        namespace,
      ) !== portId ||
      assignments.length !== 1 ||
      from.length !== 1 ||
      to.length !== 1 ||
      target === undefined ||
      bindingKey === undefined ||
      targets.has(bindingKey) ||
      formalMessageExpression(inbound ? from[0] : to[0], context) !==
        `$${target}` ||
      field === undefined ||
      payloadField === undefined ||
      !Object.hasOwn(fields, target) ||
      payloadField.kind !== fields[target]
    ) {
      error(
        issues,
        "invalid-message-binding",
        "Expected a direct type-compatible XPath assignment between one payload field and a process field",
        association,
      );
      continue;
    }
    targets.add(bindingKey);
    bindings.push({ name: field, source: target, kind: payloadField.kind });
  }
  return bindings;
}

export function readSendTask(
  element: Element,
  id: string,
  context: ReadContext,
  messages: ReadonlyMap<string, MessageDeclaration>,
): BpmnSendTask | undefined {
  const { issues, namespace } = context;
  checkAttributes(
    element,
    ["id", "name", "messageRef", "implementation"],
    issues,
  );
  checkChildren(
    element,
    [
      "documentation",
      "incoming",
      "outgoing",
      "ioSpecification",
      "dataInputAssociation",
    ],
    issues,
  );
  const implementation = attr(element, "implementation");
  if (implementation !== undefined && implementation !== "##unspecified")
    error(
      issues,
      "unsupported-send-implementation",
      "Send Tasks use the registered message transport",
      element,
    );

  const reference = attr(element, "messageRef");
  const messageId = reference && localRef(reference, element, namespace);
  const message = messageId ? messages.get(messageId) : undefined;
  if (message === undefined) {
    error(
      issues,
      "invalid-send-message",
      "Expected a local versioned Message reference",
      element,
    );
    return;
  }

  const specifications = named(element, "ioSpecification");
  const specification = specifications[0];
  if (specification === undefined || specifications.length !== 1) {
    error(
      issues,
      "invalid-send-input",
      "Expected one Send Task IO Specification",
      element,
    );
    return;
  }
  checkAttributes(specification, ["id"], issues);
  checkChildren(
    specification,
    ["documentation", "dataInput", "inputSet", "outputSet"],
    issues,
  );
  const ports = named(specification, "dataInput");
  const port = ports[0];
  const idRef = port && attr(port, "id");
  const subject = port && attr(port, "itemSubjectRef");
  if (
    !port ||
    ports.length !== 1 ||
    !idRef ||
    !subject ||
    localRef(subject, port, namespace) !== message.itemId ||
    xmlBoolean(port, "isCollection", issues)
  ) {
    error(
      issues,
      "invalid-send-input",
      "Expected one Data Input with the Message ItemDefinition",
      element,
    );
    return;
  }
  checkAttributes(
    port,
    ["id", "name", "itemSubjectRef", "isCollection"],
    issues,
  );
  checkChildren(port, ["documentation"], issues);
  const inputSets = named(specification, "inputSet");
  const outputSets = named(specification, "outputSet");
  const inputSet = inputSets[0];
  const outputSet = outputSets[0];
  const refs = inputSet ? named(inputSet, "dataInputRefs") : [];
  if (
    !inputSet ||
    inputSets.length !== 1 ||
    !outputSet ||
    outputSets.length !== 1 ||
    refs.length !== 1 ||
    localRef(refs[0]?.textContent ?? "", inputSet, namespace) !== idRef
  ) {
    error(
      issues,
      "invalid-send-input",
      "Expected one Input Set referencing the Data Input and one empty Output Set",
      element,
    );
    return;
  }
  checkAttributes(inputSet, ["id", "name"], issues);
  checkChildren(inputSet, ["documentation", "dataInputRefs"], issues);
  checkAttributes(outputSet, ["id", "name"], issues);
  checkChildren(outputSet, ["documentation"], issues);
  const inputs = messageAssignments(element, context, message, idRef, "input");
  const bindings = new Set(inputs.map(({ name }) => name));
  for (const [name, { required }] of Object.entries(message.contract.fields))
    if (required && !bindings.has(name))
      error(
        issues,
        "missing-send-binding",
        `Send Task requires a process binding for ${name}`,
        element,
      );
  return { id, kind: "sendTask", message: message.contract, inputs };
}
