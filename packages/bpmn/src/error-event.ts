import type { BpmnBoundaryError } from "./model.js";
import { localRef, type ReadContext, required } from "./profile.js";
import {
  attr,
  checkAttributes,
  checkChildren,
  type Element,
  error,
  named,
} from "./xml.js";

export interface ErrorContext extends ReadContext {
  readonly errors: ReadonlyMap<string, Element>;
}

export function readErrorCode(
  event: Element,
  context: ErrorContext,
): string | undefined {
  const { issues } = context;
  if (
    [
      "dataInput",
      "dataInputAssociation",
      "inputSet",
      "dataOutput",
      "dataOutputAssociation",
      "outputSet",
    ].some((name) => named(event, name).length > 0)
  ) {
    error(
      issues,
      "unsupported-error-payload",
      "BPMN Error payloads are outside this profile",
      event,
    );
    return;
  }
  const definitions = named(event, "errorEventDefinition");
  const [definition] = definitions;
  if (definition === undefined || definitions.length !== 1) {
    error(
      issues,
      "unsupported-error-event",
      "Expected one Error Event Definition",
      event,
    );
    return;
  }
  checkAttributes(definition, ["id", "errorRef"], issues);
  checkChildren(definition, ["documentation"], issues);
  const reference = attr(definition, "errorRef");
  if (reference === undefined) {
    error(
      issues,
      "unsupported-error-catch-all",
      "An explicit errorRef is required",
      event,
    );
    return;
  }
  return readDeclaredErrorCode(reference, definition, context, event);
}

export function readDeclaredErrorCode(
  reference: string,
  referenceElement: Element,
  {
    errors,
    namespace,
    issues,
  }: Pick<ErrorContext, "errors" | "namespace" | "issues">,
  event = referenceElement,
): string | undefined {
  const id = localRef(reference, referenceElement, namespace);
  const declaration = id === undefined ? undefined : errors.get(id);
  if (declaration === undefined) {
    error(
      issues,
      "invalid-error-reference",
      "errorRef must identify an Error in these BPMN Definitions",
      event,
    );
    return;
  }
  if (attr(declaration, "structureRef") !== undefined) {
    error(
      issues,
      "unsupported-error-payload",
      "BPMN Error payloads are outside this profile",
      event,
    );
    return;
  }
  const code = attr(declaration, "errorCode");
  if (code === undefined || code.trim() === "") {
    error(
      issues,
      "invalid-error-code",
      "The referenced Error requires a nonempty errorCode",
      event,
    );
    return;
  }
  return code;
}

export function readBoundaryError(
  event: Element,
  context: ErrorContext,
): BpmnBoundaryError | undefined {
  const { issues, namespace } = context;
  checkAttributes(
    event,
    ["id", "name", "attachedToRef", "cancelActivity"],
    issues,
  );
  checkChildren(
    event,
    ["documentation", "incoming", "outgoing", "errorEventDefinition"],
    issues,
  );
  const id = required(event, "id", issues);
  const reference = attr(event, "attachedToRef");
  const attachedTo =
    reference === undefined ? undefined : localRef(reference, event, namespace);
  if (attachedTo === undefined)
    error(
      issues,
      "invalid-error-attachment",
      "Expected a local activity reference",
      event,
    );
  const interrupting = attr(event, "cancelActivity")?.trim();
  if (
    interrupting !== undefined &&
    interrupting !== "true" &&
    interrupting !== "1"
  )
    error(
      issues,
      "unsupported-error-event",
      "An Error Boundary Event must interrupt its activity",
      event,
    );
  const errorCode = readErrorCode(event, context);
  if (id !== undefined && attachedTo !== undefined && errorCode !== undefined)
    return { id, kind: "boundaryError", attachedTo, errorCode };
  return undefined;
}
