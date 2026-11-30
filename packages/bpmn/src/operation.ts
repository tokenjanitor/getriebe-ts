import { type ErrorContext, readDeclaredErrorCode } from "./error-event.js";
import { type MessageDeclaration, messageAssignments } from "./message.js";
import type { BpmnDataInput, BpmnDataOutput, BpmnOperation } from "./model.js";
import { localRef, required, xmlBoolean } from "./profile.js";
import {
  attr,
  checkAttributes,
  checkChildren,
  type Element,
  error,
  named,
} from "./xml.js";

interface OperationDeclaration {
  readonly operation: BpmnOperation;
  readonly input: MessageDeclaration;
  readonly output?: MessageDeclaration;
}

interface OperationContext
  extends Pick<ErrorContext, "errors" | "namespace" | "issues"> {
  readonly messages: ReadonlyMap<string, MessageDeclaration>;
}

export function readOperations(root: Element, context: OperationContext) {
  const { issues } = context;
  const operations = new Map<string, OperationDeclaration>();
  for (const owner of named(root, "interface")) {
    checkAttributes(owner, ["id", "name"], issues);
    checkChildren(owner, ["documentation", "operation"], issues);
    const interfaceId = required(owner, "id", issues);
    required(owner, "name", issues);
    for (const declaration of named(owner, "operation")) {
      checkAttributes(declaration, ["id", "name"], issues);
      checkChildren(
        declaration,
        ["documentation", "inMessageRef", "outMessageRef", "errorRef"],
        issues,
      );
      const id = required(declaration, "id", issues);
      required(declaration, "name", issues);
      const input = operationMessage(
        declaration,
        "inMessageRef",
        context,
        true,
      );
      const output = operationMessage(
        declaration,
        "outMessageRef",
        context,
        false,
      );
      const errorCodes = new Set<string>();
      for (const reference of named(declaration, "errorRef")) {
        checkAttributes(reference, [], issues);
        checkChildren(reference, [], issues);
        const code = readDeclaredErrorCode(
          reference.textContent ?? "",
          reference,
          context,
          declaration,
        );
        if (code === undefined) continue;
        if (errorCodes.has(code))
          error(
            issues,
            "duplicate-operation-error",
            `Operation already declares the Error code ${code}`,
            reference,
          );
        errorCodes.add(code);
      }
      if (!id || !interfaceId || !input) continue;
      operations.set(id, {
        operation: {
          id,
          interfaceId,
          input: input.contract,
          ...(output === undefined ? {} : { output: output.contract }),
          errorCodes: [...errorCodes],
        },
        input,
        ...(output === undefined ? {} : { output }),
      });
    }
  }
  return operations;
}

function operationMessage(
  operation: Element,
  name: "inMessageRef" | "outMessageRef",
  { issues, messages, namespace }: OperationContext,
  mandatory: boolean,
): MessageDeclaration | undefined {
  const references = named(operation, name);
  const [reference] = references;
  if (!mandatory && references.length === 0) return;
  if (reference) {
    checkAttributes(reference, [], issues);
    checkChildren(reference, [], issues);
  }
  const id =
    reference && localRef(reference.textContent ?? "", reference, namespace);
  const message = id === undefined ? undefined : messages.get(id);
  if (references.length === 1 && message !== undefined) return message;
  error(
    issues,
    "invalid-operation-message",
    `Expected one local Message in ${name}`,
    operation,
  );
  return undefined;
}

function structuredBindings(
  task: Element,
  io: Element,
  message: MessageDeclaration | undefined,
  direction: "input" | "output",
  context: ErrorContext,
) {
  const { issues, namespace } = context;
  const [portName, setName, refName, associationName] =
    direction === "input"
      ? ["dataInput", "inputSet", "dataInputRefs", "dataInputAssociation"]
      : ["dataOutput", "outputSet", "dataOutputRefs", "dataOutputAssociation"];
  const count = message === undefined ? 0 : 1;
  const ports = named(io, portName);
  const sets = named(io, setName);
  const [port] = ports;
  const [set] = sets;
  const references = set === undefined ? [] : named(set, refName);
  const [reference] = references;
  const portId = port && required(port, "id", issues);
  if (port) {
    checkAttributes(
      port,
      ["id", "name", "itemSubjectRef", "isCollection"],
      issues,
    );
    checkChildren(port, ["documentation"], issues);
  }
  if (set) {
    checkAttributes(set, ["id", "name"], issues);
    checkChildren(set, ["documentation", refName], issues);
  }
  if (reference) {
    checkAttributes(reference, [], issues);
    checkChildren(reference, [], issues);
  }
  if (
    ports.length !== count ||
    sets.length !== 1 ||
    references.length !== count ||
    (message === undefined
      ? named(task, associationName).length > 0
      : port === undefined ||
        portId === undefined ||
        reference === undefined ||
        localRef(reference.textContent ?? "", reference, namespace) !==
          portId ||
        localRef(attr(port, "itemSubjectRef") ?? "", port, namespace) !==
          message.itemId ||
        xmlBoolean(port, "isCollection", issues) === true)
  ) {
    error(
      issues,
      "invalid-operation-io",
      message === undefined
        ? `Expected an empty ${setName} without ${direction} associations`
        : `Expected one ${setName} referencing the ${portName} with the Message ItemDefinition`,
      task,
    );
    return [];
  }
  if (message === undefined || portId === undefined) return [];
  const bindings = messageAssignments(
    task,
    context,
    message,
    portId,
    direction,
  );
  const names = new Set<string>();
  for (const { name } of bindings) {
    if (names.has(name))
      error(
        issues,
        "duplicate-operation-binding",
        `More than one binding for ${name}`,
        task,
      );
    names.add(name);
  }
  for (const [name, { required }] of Object.entries(message.contract.fields))
    if (required && !names.has(name))
      error(
        issues,
        "missing-operation-binding",
        `Operation needs a process binding for ${name}`,
        task,
      );
  return bindings;
}

export function readOperationBinding(
  task: Element,
  reference: string,
  operations: ReadonlyMap<string, OperationDeclaration>,
  context: ErrorContext,
):
  | {
      operation: BpmnOperation;
      inputs: BpmnDataInput[];
      outputs: BpmnDataOutput[];
    }
  | undefined {
  const { issues, namespace } = context;
  const id = localRef(reference, task, namespace);
  const resolved = id === undefined ? undefined : operations.get(id);
  if (resolved === undefined) {
    error(
      issues,
      "invalid-operation-reference",
      "operationRef must identify an Operation of a local BPMN Interface",
      task,
    );
    return;
  }
  const specifications = named(task, "ioSpecification");
  const [io] = specifications;
  if (io === undefined || specifications.length !== 1) {
    error(
      issues,
      "invalid-operation-io",
      "Expected one I/O specification for the Operation",
      task,
    );
    return;
  }
  checkAttributes(io, ["id"], issues);
  checkChildren(
    io,
    ["documentation", "dataInput", "dataOutput", "inputSet", "outputSet"],
    issues,
  );
  return {
    operation: resolved.operation,
    inputs: structuredBindings(task, io, resolved.input, "input", context),
    outputs: structuredBindings(
      task,
      io,
      resolved.output,
      "output",
      context,
    ).map(({ name, kind, source }) => ({ name, kind, target: source })),
  };
}
