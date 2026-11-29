import { createHash } from "node:crypto";
import type {
  BpmnDiagnostic,
  BpmnModel,
  BpmnProcessReference,
} from "@getriebe/bpmn";
import {
  type MessageContract,
  type MessageType,
  messageTypeKey,
} from "@getriebe/process-values";
import { Effect } from "effect";
import type { StorageTransaction } from "../persistence/transactions.ts";

function registryKey(type: MessageType): string {
  return createHash("sha256").update(messageTypeKey(type)).digest("hex");
}

function signature({ fields }: MessageContract): string {
  return JSON.stringify(
    Object.keys(fields)
      .sort()
      .map((name) => {
        const field = fields[name];
        return [name, field?.kind, field?.required];
      }),
  );
}

interface Registration {
  readonly signature: string;
  readonly owner?: BpmnProcessReference;
}

export const getMessageRegistration = Effect.fn("Messages.getRegistration")(
  function* (tx: StorageTransaction, type: MessageType) {
    const record = yield* tx.get("message-contracts", registryKey(type));
    if (record === undefined) return undefined;
    if (
      record === null ||
      Array.isArray(record) ||
      typeof record !== "object" ||
      !("signature" in record) ||
      typeof record.signature !== "string"
    )
      throw new TypeError("Invalid stored message contract");
    const owner = "owner" in record ? record.owner : undefined;
    if (owner === undefined)
      return { signature: record.signature } satisfies Registration;
    if (
      owner === null ||
      Array.isArray(owner) ||
      typeof owner !== "object" ||
      !("targetNamespace" in owner) ||
      typeof owner.targetNamespace !== "string" ||
      !("processId" in owner) ||
      typeof owner.processId !== "string"
    )
      throw new TypeError("Invalid stored message start owner");
    return {
      signature: record.signature,
      owner: {
        targetNamespace: owner.targetNamespace,
        processId: owner.processId,
      },
    } satisfies Registration;
  },
);

export const checkMessageContracts = Effect.fn("Messages.checkContracts")(
  function* (tx: StorageTransaction, model: BpmnModel) {
    const diagnostics: BpmnDiagnostic[] = [];
    const starts = new Map(
      model.nodes.flatMap((node) =>
        node.kind === "messageStart"
          ? [[messageTypeKey(node.message.type), node.id] as const]
          : [],
      ),
    );
    for (const contract of model.messages ?? []) {
      const { type } = contract;
      const registered = yield* getMessageRegistration(tx, type);
      if (registered === undefined) continue;
      if (registered.signature !== signature(contract)) {
        diagnostics.push({
          severity: "error",
          code: "message-contract-changed",
          elementId: type.id,
          message: `Message {${type.namespace}}${type.id} already has a different payload contract`,
        });
      }
      const event = starts.get(messageTypeKey(type));
      if (
        event !== undefined &&
        registered.owner !== undefined &&
        (registered.owner.processId !== model.processId ||
          registered.owner.targetNamespace !== model.targetNamespace)
      )
        diagnostics.push({
          severity: "error",
          code: "message-start-conflict",
          elementId: event,
          message: `Message {${type.namespace}}${type.id} already starts another process series`,
        });
    }
    return diagnostics;
  },
);

export const registerMessageContracts = Effect.fn("Messages.registerContracts")(
  function* (tx: StorageTransaction, model: BpmnModel) {
    const diagnostics = yield* checkMessageContracts(tx, model);
    if (diagnostics.length > 0)
      throw new TypeError("Cannot register conflicting message contracts");
    const starts = new Set(
      model.nodes.flatMap((node) =>
        node.kind === "messageStart" ? [messageTypeKey(node.message.type)] : [],
      ),
    );
    for (const contract of model.messages ?? []) {
      const registered = yield* getMessageRegistration(tx, contract.type);
      const owner =
        registered?.owner ??
        (starts.has(messageTypeKey(contract.type))
          ? {
              targetNamespace: model.targetNamespace,
              processId: model.processId,
            }
          : undefined);
      if (registered !== undefined && registered.owner === owner) continue;
      yield* tx.put("message-contracts", registryKey(contract.type), {
        signature: signature(contract),
        ...(owner === undefined ? {} : { owner: { ...owner } }),
      });
    }
  },
);
