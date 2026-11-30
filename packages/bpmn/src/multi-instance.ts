import { compileResourceLookup } from "@getriebe/expressions";
import type { BpmnMultiInstance } from "./model.js";
import {
  fieldType,
  localRef,
  type ReadContext,
  readExpression,
  readExpressionSource,
  readResource,
  type readTaskData,
  required,
  xmlBoolean,
} from "./profile.js";
import {
  attr,
  checkAttributes,
  checkChildren,
  type Element,
  error,
  named,
  XSI_NAMESPACE,
} from "./xml.js";

function singleton(
  parent: Element,
  name: string,
  context: ReadContext,
): Element | undefined {
  const elements = named(parent, name);
  const element = elements[0];
  if (elements.length === 1 && element) return element;
  error(
    context.issues,
    "invalid-multi-instance",
    `Expected one ${name} in a Multi-Instance User Task`,
    parent,
  );
  return;
}

function collectionPort(
  loop: Element,
  name: "loopDataInputRef" | "loopDataOutputRef",
  context: ReadContext,
) {
  const element = singleton(loop, name, context);
  if (element === undefined) return;
  checkAttributes(element, [], context.issues);
  checkChildren(element, [], context.issues);
  return localRef(element.textContent ?? "", element, context.namespace);
}

function localItem(
  loop: Element,
  name: "inputDataItem" | "outputDataItem",
  kind: "string" | "boolean",
  context: ReadContext,
): string | undefined {
  const element = singleton(loop, name, context);
  if (element === undefined) return;
  checkAttributes(
    element,
    ["id", "name", "itemSubjectRef", "isCollection"],
    context.issues,
  );
  checkChildren(element, ["documentation"], context.issues);
  const id = required(element, "id", context.issues);
  const itemName = attr(element, "name") ?? id;
  if (!itemName || fieldType(element, context) !== kind) {
    error(
      context.issues,
      "invalid-multi-instance",
      `Expected a named scalar ${kind} ${name}`,
      element,
    );
    return;
  }
  return itemName;
}

function readRoleLookup(
  owner: Element,
  resourceId: string,
  inputItem: string,
  context: ReadContext,
) {
  const binding = singleton(owner, "resourceParameterBinding", context);
  if (binding === undefined) return;
  checkAttributes(binding, ["id", "parameterRef"], context.issues);
  checkChildren(binding, ["expression", "documentation"], context.issues);
  const ref = attr(binding, "parameterRef") ?? "";
  const parameter = localRef(ref, binding, context.namespace);
  if (
    parameter === undefined ||
    parameter !== context.resourceParameters.get(resourceId)
  ) {
    error(
      context.issues,
      "invalid-multi-instance-role",
      "Expected the Potential Owner Resource's declared parameter",
      binding,
    );
    return;
  }
  const expression = singleton(binding, "expression", context);
  if (expression === undefined) return;
  if (expression.getAttributeNS(XSI_NAMESPACE, "type") === null) {
    error(
      context.issues,
      "invalid-multi-instance-role",
      "Expected a BPMN FormalExpression",
      expression,
    );
    return;
  }
  const source = readExpressionSource(expression, context);
  if (source === undefined) return;
  try {
    const mapping = compileResourceLookup({ ...source, inputName: inputItem });
    for (const target of new Set(Object.values(mapping))) {
      if (
        !context.resourceIds.has(target) ||
        context.resourceParameters.has(target)
      ) {
        error(
          context.issues,
          "invalid-multi-instance-role",
          `Lookup target must be an unparameterized Resource in this model: ${JSON.stringify(target)}`,
          expression,
        );
        return;
      }
    }
    return mapping;
  } catch (cause) {
    error(
      context.issues,
      "invalid-multi-instance-role",
      cause instanceof Error ? cause.message : "Invalid role lookup",
      expression,
    );
    return;
  }
}

function readRole(task: Element, inputItem: string, context: ReadContext) {
  const owner = named(task, "potentialOwner")[0];
  const resourceId = readResource(task, context, true);
  if (owner === undefined || resourceId === undefined) {
    error(
      context.issues,
      "invalid-multi-instance-role",
      "Expected one Potential Owner with a fixed Resource or a role lookup",
      task,
    );
    return;
  }
  const hasBinding = named(owner, "resourceParameterBinding").length > 0;
  if (hasBinding !== context.resourceParameters.has(resourceId)) {
    error(
      context.issues,
      "invalid-multi-instance-role",
      "Expected a fixed Resource without a binding or a parameterized Resource with a lookup",
      owner,
    );
    return;
  }
  if (!hasBinding) return { resourceId };
  const roleByItem = readRoleLookup(owner, resourceId, inputItem, context);
  return roleByItem === undefined ? undefined : { roleByItem };
}

export function readMultiInstance(
  task: Element,
  data: ReturnType<typeof readTaskData>,
  context: ReadContext,
): BpmnMultiInstance | undefined {
  const loop = singleton(task, "multiInstanceLoopCharacteristics", context);
  if (loop === undefined) return;
  checkAttributes(loop, ["id", "isSequential", "behavior"], context.issues);
  checkChildren(
    loop,
    [
      "loopDataInputRef",
      "loopDataOutputRef",
      "inputDataItem",
      "outputDataItem",
      "completionCondition",
      "documentation",
    ],
    context.issues,
  );
  const behavior = attr(loop, "behavior") ?? "All";
  const sequential = xmlBoolean(loop, "isSequential", context.issues);
  if (
    behavior !== "All" ||
    named(task, "standardLoopCharacteristics").length > 0 ||
    named(task, "humanPerformer").length > 0
  ) {
    error(
      context.issues,
      "unsupported-multi-instance",
      "Multi-Instance User Tasks require behavior All and role assignment through a Potential Owner",
      loop,
    );
    return;
  }
  const inputRef = collectionPort(loop, "loopDataInputRef", context);
  const outputRef = collectionPort(loop, "loopDataOutputRef", context);
  const inputPort =
    inputRef === undefined ? undefined : data.inputPorts.get(inputRef);
  const outputPort =
    outputRef === undefined ? undefined : data.outputPorts.get(outputRef);
  const inputCollection = data.inputs.find(
    ({ name }) => name === inputPort?.name,
  );
  const outputCollection = data.outputs.find(
    ({ name }) => name === outputPort?.name,
  );
  const inputItem = localItem(loop, "inputDataItem", "string", context);
  const outputItem = localItem(loop, "outputDataItem", "boolean", context);
  if (
    inputCollection?.kind !== "string-list" ||
    outputCollection?.kind !== "boolean-list" ||
    data.outputs.length !== 1 ||
    data.inputs.some(
      ({ kind, name }) =>
        name === inputItem ||
        (name !== inputCollection.name &&
          (kind === "string-list" || kind === "boolean-list")),
    )
  ) {
    error(
      context.issues,
      "invalid-multi-instance",
      "Expected one mapped string input collection, optional scalar inputs with distinct names and one mapped boolean output collection",
      loop,
    );
    return;
  }
  if (inputItem === undefined || outputItem === undefined) return;
  const conditions = named(loop, "completionCondition");
  let completionCondition: BpmnMultiInstance["completionCondition"];
  if (conditions.length > 0) {
    const condition = singleton(loop, "completionCondition", context);
    if (condition === undefined) return;
    const outputElement = named(loop, "outputDataItem")[0];
    if (outputElement === undefined || !attr(outputElement, "name")?.trim()) {
      error(
        context.issues,
        "invalid-multi-instance",
        "A Completion Condition requires a named Boolean outputDataItem",
        task,
      );
      return;
    }
    completionCondition = readExpression(
      condition,
      { ...context, fields: { [outputItem]: "boolean" } },
      "boolean",
      task,
    );
    if (completionCondition === undefined) return;
  }
  const role = readRole(task, inputItem, context);
  if (role === undefined) return;
  return {
    inputCollection,
    outputCollection,
    inputItem,
    outputItem,
    ...(completionCondition === undefined ? {} : { completionCondition }),
    ...(sequential ? { sequential: true } : {}),
    ...role,
  };
}
