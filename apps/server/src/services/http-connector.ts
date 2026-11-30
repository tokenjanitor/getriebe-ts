import {
  request as requestHttp,
  validateHeaderName,
  validateHeaderValue,
} from "node:http";
import { request as requestHttps } from "node:https";
import type { BpmnHttpFaultRule } from "@getriebe/bpmn";
import {
  decodeProcessValue,
  type EncodedProcessValue,
  encodeProcessValue,
  type ProcessData,
} from "@getriebe/process-values";
import { Effect, Redacted } from "effect";
import { StartupConfigurationError } from "../auth/bootstrap.ts";
import {
  type ConnectorDescription,
  ConnectorFailure,
  connectorValueKinds,
  type ServiceConnector,
} from "./connectors.ts";
import { fault, type ServiceFields } from "./handlers.ts";

export interface HttpConnectionOptions {
  readonly name: string;
  readonly baseUrl: string;
  readonly auth?: {
    readonly header: string;
    readonly value: Redacted.Redacted<string>;
    readonly format?: "raw" | "bearer";
  };
}

const timeoutMs = 10_000;
const maxResponseBytes = 1024 * 1024;
const reservedHeaders = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "expect",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const description = {
  id: "http-rest",
  version: "1",
  label: "HTTP / REST",
  settings: [
    { id: "method", label: "HTTP method", choices: ["GET", "POST"] },
    {
      id: "path",
      label: "Relative path",
      pattern:
        "^(?:(?!\\.{1,2}(?:/|$))[A-Za-z0-9._~-]+/)*(?!\\.{1,2}$)[A-Za-z0-9._~-]+$(?![\\s\\S])",
      hint: "Use a relative path such as reservations/status, without a leading slash, dot segments, query or fragment",
    },
  ],
  inputs: connectorValueKinds,
  outputs: connectorValueKinds,
} as const satisfies ConnectorDescription;

function prepareConnection(options: HttpConnectionOptions) {
  try {
    const base = new URL(options.baseUrl);
    if (
      !["http:", "https:"].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      throw new TypeError();
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    const auth = options.auth;
    if (auth !== undefined) {
      validateHeaderName(auth.header);
      if (reservedHeaders.has(auth.header.toLowerCase())) throw new TypeError();
      const value = Redacted.value(auth.value);
      if (value.length === 0 || value.trim() !== value) throw new TypeError();
      validateHeaderValue(auth.header, value);
    }
    return { base, auth };
  } catch {
    throw new StartupConfigurationError(
      "Invalid HTTP connector base URL or authentication header",
    );
  }
}

function exchange(
  target: URL,
  method: string,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
  signal: AbortSignal,
  rules: readonly BpmnHttpFaultRule[],
): Promise<{ status: number; body?: string }> {
  const request = target.protocol === "https:" ? requestHttps : requestHttp;
  return new Promise((resolve, reject) => {
    let rejectedStatus: number | undefined;
    const incomplete = (cause: unknown) =>
      rejectedStatus === undefined
        ? reject(cause)
        : resolve({ status: rejectedStatus });
    const call = request(
      target,
      {
        method,
        headers,
        signal,
        agent: false,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        response.on("error", incomplete);
        if (status < 200 || status >= 300) {
          rejectedStatus = status;
          if (!rules.some((rule) => rule.status === status)) {
            resolve({ status });
            response.destroy();
            return;
          }
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > maxResponseBytes) {
            incomplete(
              new ConnectorFailure({
                reason: "response",
                unknownOutcome: method === "POST",
              }),
            );
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () =>
          resolve({ status, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    call.on("error", incomplete);
    call.end(body);
  });
}

function matchFault(
  rules: readonly BpmnHttpFaultRule[],
  status: number,
  body: string | undefined,
): string | undefined {
  if (body === undefined) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded))
    return undefined;
  const payload = decoded as Record<string, unknown>;
  return rules.find(
    (rule) =>
      rule.status === status &&
      Object.hasOwn(payload, rule.field) &&
      payload[rule.field] === rule.equals,
  )?.errorCode;
}

function includesSecret(value: EncodedProcessValue, secret: string): boolean {
  if (typeof value === "string") return value.includes(secret);
  return (
    Array.isArray(value) &&
    value.some((item) => typeof item === "string" && item.includes(secret))
  );
}

function outputData(
  body: string | undefined,
  fields: ServiceFields,
  secret: string | undefined,
): ProcessData {
  if (!body && Object.keys(fields).length === 0) return {};
  const decoded: unknown = JSON.parse(body ?? "");
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded))
    throw new TypeError();
  const result = decoded as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(fields).map(([name, kind]) => {
      if (!Object.hasOwn(result, name)) throw new TypeError();
      const value = decodeProcessValue(kind, result[name]);
      if (
        secret !== undefined &&
        includesSecret(encodeProcessValue(value), secret)
      )
        throw new TypeError();
      return [name, value];
    }),
  );
}

export function createHttpConnector(
  options: readonly HttpConnectionOptions[],
): ServiceConnector {
  const connections = new Map(
    options.map((connection) => [
      connection.name,
      prepareConnection(connection),
    ]),
  );
  if (connections.size !== options.length)
    throw new StartupConfigurationError(
      "HTTP connector connection names must be unique",
    );
  return {
    description,
    connections: [...connections.keys()],
    invoke: ({ binding, contract, inputs }) =>
      Effect.tryPromise({
        try: async (signal) => {
          const connection = connections.get(binding.connection);
          if (connection === undefined)
            throw new ConnectorFailure({ reason: "connection" });
          const { method, path } = binding.configuration;
          if (
            (method !== "GET" && method !== "POST") ||
            path === undefined ||
            !new RegExp(description.settings[1].pattern, "u").test(path)
          )
            throw new ConnectorFailure({ reason: "connection" });
          const target = new URL(path, connection.base);
          const values = Object.entries(inputs).flatMap(([name, value]) =>
            value === undefined
              ? []
              : [[name, encodeProcessValue(value)] as const],
          );
          const headers: Record<string, string> = {
            accept: "application/json",
          };
          let body: string | undefined;
          if (method === "POST") {
            body = JSON.stringify(Object.fromEntries(values));
            headers["content-type"] = "application/json";
            headers["content-length"] = String(Buffer.byteLength(body));
          } else {
            for (const [name, value] of values)
              for (const item of Array.isArray(value) ? value : [value])
                target.searchParams.append(name, String(item));
          }
          const { auth } = connection;
          const secret =
            auth === undefined ? undefined : Redacted.value(auth.value);
          if (auth !== undefined && secret !== undefined)
            Object.defineProperty(headers, auth.header, {
              value: auth.format === "bearer" ? `Bearer ${secret}` : secret,
              enumerable: true,
            });

          const rules = binding.httpFaultRules ?? [];
          const response = await exchange(
            target,
            method,
            headers,
            body,
            AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            rules,
          );
          if (response.status < 200 || response.status >= 300) {
            const code = matchFault(rules, response.status, response.body);
            if (code !== undefined) return fault(code);
            throw new ConnectorFailure({
              reason: "http",
              httpStatus: response.status,
              unknownOutcome:
                method === "POST" &&
                (response.status < 400 || response.status >= 500),
            });
          }
          try {
            return outputData(response.body, contract.outputs, secret);
          } catch {
            throw new ConnectorFailure({
              reason: "response",
              unknownOutcome: method === "POST",
            });
          }
        },
        catch: (cause) =>
          cause instanceof ConnectorFailure
            ? cause
            : new ConnectorFailure({
                reason: "transport",
                unknownOutcome: binding.configuration.method === "POST",
              }),
      }),
  };
}
