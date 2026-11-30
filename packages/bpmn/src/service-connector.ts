import type {
  BpmnConnectorBinding,
  BpmnDiagnostic,
  BpmnHttpFaultRule,
  BpmnOperation,
} from "./model.js";
import { type Element, EXTENSION_NAMESPACE, error } from "./xml.js";

export const connectorAttributes = [
  "connector",
  "connectorVersion",
  "connection",
  "connectorConfig",
  "connectorFaultRules",
] as const;

const keyPattern = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;

function httpFaultRule(value: unknown): value is BpmnHttpFaultRule {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const { status, field, equals, errorCode } = value as Record<string, unknown>;
  return (
    Object.keys(value).length === 4 &&
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599 &&
    typeof field === "string" &&
    keyPattern.test(field) &&
    typeof equals === "string" &&
    typeof errorCode === "string" &&
    errorCode.trim() !== ""
  );
}

function readHttpFaultRules(
  raw: string,
  operation: BpmnOperation | undefined,
  element: Element,
  issues: BpmnDiagnostic[],
): readonly BpmnHttpFaultRule[] | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    // The shape diagnostic also covers invalid JSON.
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length === 0 ||
    !decoded.every(httpFaultRule)
  ) {
    error(
      issues,
      "invalid-http-fault-rule",
      "Expected HTTP error statuses, JSON field names, exact string values and declared Error codes",
      element,
    );
    return undefined;
  }
  const byStatus = new Map<number, { field: string; values: Set<string> }>();
  for (const rule of decoded) {
    if (!operation?.errorCodes.includes(rule.errorCode)) {
      error(
        issues,
        "undeclared-http-fault",
        "Every HTTP fault rule must refer to an Error code declared by the Operation",
        element,
      );
      return undefined;
    }
    const matches = byStatus.get(rule.status) ?? {
      field: rule.field,
      values: new Set<string>(),
    };
    if (matches.field !== rule.field || matches.values.has(rule.equals)) {
      error(
        issues,
        "ambiguous-http-fault-rule",
        "Rules for the same HTTP status must compare different values of the same JSON field",
        element,
      );
      return undefined;
    }
    matches.values.add(rule.equals);
    byStatus.set(rule.status, matches);
  }
  return decoded;
}

export function readConnectorBinding(
  element: Element,
  issues: BpmnDiagnostic[],
  operation: BpmnOperation | undefined,
): BpmnConnectorBinding | undefined {
  const [id, version, connection, raw, rawRules] = connectorAttributes.map(
    (key) => element.getAttributeNS(EXTENSION_NAMESPACE, key),
  );
  const invalid = (message: string) =>
    error(issues, "invalid-service-connector", message, element);
  if (element.hasAttributeNS(EXTENSION_NAMESPACE, "handler")) {
    invalid(
      "A Service Task must use either a registered handler or a connector",
    );
    return undefined;
  }
  if (
    !id ||
    !version ||
    !connection ||
    !keyPattern.test(id) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(version) ||
    !keyPattern.test(connection)
  ) {
    invalid(
      "A Service Task connector requires an ID, version and named connection",
    );
    return undefined;
  }
  let httpFaultRules: readonly BpmnHttpFaultRule[] | undefined;
  if (rawRules != null) {
    if (id !== "http-rest" || version !== "1") {
      invalid("HTTP fault rules require HTTP / REST Connector version 1");
      return undefined;
    }
    httpFaultRules = readHttpFaultRules(rawRules, operation, element, issues);
    if (httpFaultRules === undefined) return;
  }
  try {
    const configuration: unknown = raw == null ? {} : JSON.parse(raw);
    if (
      configuration === null ||
      typeof configuration !== "object" ||
      Array.isArray(configuration) ||
      Object.values(configuration).some((value) => typeof value !== "string")
    )
      throw new TypeError();
    return {
      id,
      version,
      connection,
      configuration: configuration as Record<string, string>,
      ...(httpFaultRules === undefined ? {} : { httpFaultRules }),
    };
  } catch {
    invalid("Connector configuration must be a JSON object of text settings");
    return undefined;
  }
}
