import { MAX_TIMER_DURATION_MS } from "@getriebe/process-values";
import type { BpmnBoundaryTimer, BpmnIntermediateTimer } from "./model.js";
import {
  localRef,
  type ReadContext,
  readExpression,
  required,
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

const fixedDuration =
  /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d{1,3}))?S)?)?$/u;

function durationMilliseconds(value: string): number | undefined {
  const match = fixedDuration.exec(value);
  if (match === null || match[0] !== value || value.endsWith("T")) return;
  const [
    ,
    days = "0",
    hours = "0",
    minutes = "0",
    seconds = "0",
    fraction = "",
  ] = match;
  const total =
    BigInt(days) * 86_400_000n +
    BigInt(hours) * 3_600_000n +
    BigInt(minutes) * 60_000n +
    BigInt(seconds) * 1_000n +
    BigInt(fraction.padEnd(3, "0"));
  return total > 0n && total <= BigInt(MAX_TIMER_DURATION_MS)
    ? Number(total)
    : undefined;
}

export function readBoundaryTimer(
  element: Element,
  context: ReadContext,
): BpmnBoundaryTimer | undefined {
  const { issues, namespace } = context;
  checkAttributes(
    element,
    ["id", "name", "attachedToRef", "cancelActivity"],
    issues,
  );
  checkChildren(
    element,
    ["documentation", "incoming", "outgoing", "timerEventDefinition"],
    issues,
  );
  const id = required(element, "id", issues);
  const reference = required(element, "attachedToRef", issues);
  const attachedTo =
    reference === undefined
      ? undefined
      : localRef(reference, element, namespace);
  if (reference !== undefined && attachedTo === undefined)
    error(
      issues,
      "invalid-timer-attachment",
      "Expected a local activity reference",
      element,
    );
  const cancel = attr(element, "cancelActivity")?.trim();
  const interrupting = cancel !== "false" && cancel !== "0";
  if (
    interrupting &&
    cancel !== undefined &&
    cancel !== "true" &&
    cancel !== "1"
  )
    error(
      issues,
      "unsupported-boundary-timer",
      "Expected a BPMN boolean for cancelActivity",
      element,
    );

  const timing = readTiming(element, context, "unsupported-boundary-timer");
  if (id !== undefined && attachedTo !== undefined && timing !== undefined)
    return {
      id,
      kind: "boundaryTimer",
      attachedTo,
      ...(interrupting ? {} : { interrupting: false }),
      ...timing,
    };
  return undefined;
}

export function readIntermediateTimer(
  element: Element,
  context: ReadContext,
): BpmnIntermediateTimer | undefined {
  const { issues } = context;
  checkAttributes(element, ["id", "name"], issues);
  checkChildren(
    element,
    ["documentation", "incoming", "outgoing", "timerEventDefinition"],
    issues,
  );
  const id = required(element, "id", issues);
  const timing = readTiming(element, context, "unsupported-intermediate-timer");
  if (id !== undefined && timing !== undefined)
    return { id, kind: "intermediateTimer", ...timing };
  return undefined;
}

function readTiming(
  element: Element,
  context: ReadContext,
  definitionError: string,
) {
  const { issues } = context;
  const definitions = named(element, "timerEventDefinition");
  const definition = definitions[0];
  if (definition === undefined || definitions.length !== 1) {
    error(
      issues,
      definitionError,
      "Expected exactly one Timer Event Definition",
      element,
    );
    return;
  }
  checkAttributes(definition, ["id"], issues);
  checkChildren(definition, ["documentation", "timeDuration"], issues);
  const durations = named(definition, "timeDuration");
  const durationElement = durations[0];
  if (durationElement === undefined || durations.length !== 1) {
    error(
      issues,
      "invalid-timer-duration",
      "Expected exactly one timeDuration",
      element,
    );
    return;
  }
  if (
    attr(durationElement, "language") !== undefined &&
    durationElement.getAttributeNS(XSI_NAMESPACE, "type") === null
  ) {
    error(
      issues,
      "unsupported-expression-type",
      "A timeDuration with a language override requires the BPMN FormalExpression type",
      element,
    );
    return;
  }
  const duration = readExpression(durationElement, context, "string", element);
  if (duration === undefined) return;

  // The dialect's string literal syntax is JSON. Parse the whole source as one literal.
  let literal: unknown;
  try {
    literal = JSON.parse(duration.source.trim());
  } catch {
    literal = undefined;
  }
  const durationMs =
    typeof literal === "string" ? durationMilliseconds(literal) : undefined;
  if (durationMs === undefined) {
    error(
      issues,
      "invalid-timer-duration",
      "Expected a positive ISO 8601 duration string literal in the supported millisecond range",
      element,
    );
    return;
  }
  return { duration, durationMs };
}
