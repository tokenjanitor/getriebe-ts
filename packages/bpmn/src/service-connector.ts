import type { BpmnConnectorBinding, BpmnDiagnostic } from "./model.js";
import { type Element, EXTENSION_NAMESPACE, error } from "./xml.js";

export const connectorAttributes = [
  "connector",
  "connectorVersion",
  "connection",
  "connectorConfig",
] as const;

export function readConnectorBinding(
  element: Element,
  issues: BpmnDiagnostic[],
): BpmnConnectorBinding | undefined {
  const [id, version, connection, raw] = connectorAttributes.map((key) =>
    element.getAttributeNS(EXTENSION_NAMESPACE, key),
  );
  const invalid = (message: string) =>
    error(issues, "invalid-service-connector", message, element);
  if (element.hasAttributeNS(EXTENSION_NAMESPACE, "handler")) {
    invalid(
      "A Service Task must use either a registered handler or a connector",
    );
    return undefined;
  }
  const keyPattern = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;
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
    };
  } catch {
    invalid("Connector configuration must be a JSON object of text settings");
    return undefined;
  }
}
