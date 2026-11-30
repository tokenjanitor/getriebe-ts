import type { BpmnConnectorBinding } from "@getriebe/bpmn";
import type { ProcessData, ValueKind } from "@getriebe/process-values";
import { Data, type Effect } from "effect";
import { StartupConfigurationError } from "../auth/bootstrap.ts";
import type {
  ServiceContext,
  ServiceContract,
  ServiceFault,
  ServiceFields,
} from "./handlers.ts";

export const connectorValueKinds = [
  "string",
  "boolean",
  "long",
  "decimal",
  "string-list",
  "boolean-list",
] as const satisfies readonly ValueKind[];

export interface ConnectorSetting {
  readonly id: string;
  readonly label: string;
  readonly choices?: readonly string[];
  readonly pattern?: string;
  readonly hint?: string;
}

export interface ConnectorDescription {
  readonly id: string;
  readonly version: string;
  readonly label: string;
  readonly settings: readonly ConnectorSetting[];
  readonly inputs: readonly ValueKind[];
  readonly outputs: readonly ValueKind[];
}

export interface ConnectorMetadata extends ConnectorDescription {
  readonly connections: readonly string[];
}

export class ConnectorFailure extends Data.TaggedError("ConnectorFailure")<{
  readonly reason: "connection" | "transport" | "http" | "response";
  readonly unknownOutcome?: boolean;
  readonly httpStatus?: number;
}> {}

export interface ServiceConnector {
  readonly description: ConnectorDescription;
  readonly connections: readonly string[];
  readonly invoke: (request: {
    readonly binding: BpmnConnectorBinding;
    readonly contract: ServiceContract;
    readonly inputs: ProcessData;
    readonly context: ServiceContext;
  }) => Effect.Effect<ProcessData | ServiceFault, ConnectorFailure>;
}

export function configureConnectors(connectors: readonly ServiceConnector[]) {
  const registry = new Map<string, ServiceConnector>();
  for (const connector of connectors) {
    const { description, connections } = connector;
    const key = connectorKey(description);
    const isKey = (value: string) => /^[A-Za-z_][A-Za-z0-9_.-]*$/u.test(value);
    if (
      registry.has(key) ||
      !isKey(description.id) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(description.version) ||
      !connections.every(isKey) ||
      new Set(connections).size !== connections.length ||
      !description.settings.every(({ id }) => isKey(id)) ||
      new Set(description.settings.map(({ id }) => id)).size !==
        description.settings.length
    )
      throw new StartupConfigurationError(
        "Invalid or duplicate connector registration",
      );
    for (const setting of description.settings) {
      if (setting.pattern !== undefined) {
        try {
          new RegExp(setting.pattern, "u");
        } catch {
          throw new StartupConfigurationError(
            "Invalid connector setting pattern",
          );
        }
      }
    }
    registry.set(key, connector);
  }
  return registry;
}

export function connectorKey({
  id,
  version,
}: Pick<ConnectorDescription, "id" | "version">) {
  return `${id}@${version}`;
}

export function connectorMetadata({
  description,
  connections,
}: ServiceConnector): ConnectorMetadata {
  const { id, version, label, settings, inputs, outputs } = description;
  return {
    id,
    version,
    label,
    inputs,
    outputs,
    connections,
    settings: settings.map(({ id, label, choices, pattern, hint }) => ({
      id,
      label,
      ...(choices === undefined ? {} : { choices }),
      ...(pattern === undefined ? {} : { pattern }),
      ...(hint === undefined ? {} : { hint }),
    })),
  };
}

type Port = { readonly name: string; readonly kind: ValueKind };
type Ports = {
  readonly inputs: readonly Port[];
  readonly outputs: readonly Port[];
};

export function checkConnector(
  registry: ReadonlyMap<string, ServiceConnector>,
  binding: BpmnConnectorBinding,
  ports: Ports,
):
  | { readonly connector: ServiceConnector; readonly contract: ServiceContract }
  | { readonly code: string; readonly message: string } {
  const connector = registry.get(connectorKey(binding));
  if (connector === undefined)
    return {
      code: "unknown-service-connector",
      message: "The requested connector and version are unavailable",
    };
  if (!connector.connections.includes(binding.connection))
    return {
      code: "unknown-connector-connection",
      message: "The named connection is unavailable for this connector",
    };
  const { description } = connector;
  for (const setting of description.settings) {
    const value = Object.hasOwn(binding.configuration, setting.id)
      ? binding.configuration[setting.id]
      : undefined;
    if (
      !value ||
      (setting.choices && !setting.choices.includes(value)) ||
      (setting.pattern !== undefined &&
        !new RegExp(setting.pattern, "u").test(value))
    )
      return {
        code: "invalid-connector-setting",
        message: setting.hint ?? `Choose a valid value for ${setting.label}`,
      };
  }
  if (Object.keys(binding.configuration).length !== description.settings.length)
    return {
      code: "invalid-connector-setting",
      message: "The task has settings outside the connector contract",
    };

  for (const direction of ["inputs", "outputs"] as const) {
    if (
      ports[direction].some(
        ({ kind }) => !description[direction].includes(kind),
      )
    )
      return {
        code: "invalid-connector-ports",
        message: `The connector does not support one or more ${direction} types`,
      };
  }
  const fields = (list: readonly Port[]): ServiceFields =>
    Object.fromEntries(list.map(({ name, kind }) => [name, kind]));
  return {
    connector,
    contract: { inputs: fields(ports.inputs), outputs: fields(ports.outputs) },
  };
}
