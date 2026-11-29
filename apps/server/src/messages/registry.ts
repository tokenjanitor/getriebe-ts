import { createHash } from "node:crypto";
import { type BpmnDiagnostic, type BpmnModel, bpmnNodes } from "@getriebe/bpmn";
import {
  type MessageContract,
  type MessageType,
  messageTypeKey,
} from "@getriebe/process-values";
import { Effect, Schema } from "effect";
import type { StorageTransaction } from "../persistence/transactions.ts";

function registryKey(type: MessageType): string {
  return createHash("sha256").update(messageTypeKey(type)).digest("hex");
}

const signature = ({ fields }: MessageContract): string =>
  JSON.stringify(
    Object.keys(fields)
      .sort()
      .map((name) => [name, fields[name]?.kind, fields[name]?.required]),
  );

const Registration = Schema.Struct({
  signature: Schema.String,
  owner: Schema.optionalKey(
    Schema.Struct({
      targetNamespace: Schema.String,
      processId: Schema.String,
    }),
  ),
  replyField: Schema.optionalKey(Schema.String),
});
const decodeRegistration = Schema.decodeUnknownSync(Registration);

export const getMessageRegistration = Effect.fn("Messages.getRegistration")(
  function* (tx: StorageTransaction, type: MessageType) {
    const record = yield* tx.get("message-contracts", registryKey(type));
    return record === undefined ? undefined : decodeRegistration(record);
  },
);

const inspect = Effect.fn("Messages.inspectContracts")(function* (
  tx: StorageTransaction,
  model: BpmnModel,
) {
  const diagnostics: BpmnDiagnostic[] = [];
  const writes: { key: string; registration: typeof Registration.Type }[] = [];
  const starts = new Map<string, string>();
  const ends = new Map<string, { elementId: string; field: string }>();
  const exchanges = new Map(
    (model.messageExchanges ?? []).map((entry) => [entry.catchEventId, entry]),
  );
  function reject(code: string, message: string, elementId: string) {
    diagnostics.push({ severity: "error", code, message, elementId });
  }
  for (const node of bpmnNodes(model)) {
    if (node.kind === "messageStart")
      starts.set(messageTypeKey(node.message.type), node.id);
    else if (node.kind === "messageCatch") {
      const exchange = exchanges.get(node.id);
      if (exchange === undefined)
        throw new TypeError("Message Catch Event has no normalized exchange");
      const messageKey = messageTypeKey(node.message.type);
      const previous = ends.get(messageKey);
      if (previous !== undefined && previous.field !== exchange.incomingField)
        reject(
          "message-correlation-changed",
          "The reply type requires the same correlation field at each receiver",
          node.id,
        );
      ends.set(messageKey, {
        elementId: node.id,
        field: exchange.incomingField,
      });
    }
  }

  for (const contract of model.messages ?? []) {
    const { type } = contract;
    const key = messageTypeKey(type);
    const registered = yield* getMessageRegistration(tx, type);
    const contractSignature = signature(contract);
    const start = starts.get(key);
    const reply = ends.get(key);
    const owner = registered?.owner;
    const replyField = registered?.replyField;
    const name = `{${type.namespace}}${type.id}`;
    if (registered !== undefined && registered.signature !== contractSignature)
      reject(
        "message-contract-changed",
        `Message ${name} already has a different payload contract`,
        type.id,
      );
    if (
      start !== undefined &&
      owner !== undefined &&
      (owner.processId !== model.processId ||
        owner.targetNamespace !== model.targetNamespace)
    )
      reject(
        "message-start-conflict",
        `Message ${name} already starts another process series`,
        start,
      );
    if (
      (reply !== undefined && (start !== undefined || owner !== undefined)) ||
      (start !== undefined && replyField !== undefined)
    )
      reject(
        "message-purpose-conflict",
        `Message ${name} cannot serve as both a Start Event and a correlated reply`,
        type.id,
      );
    if (
      reply !== undefined &&
      replyField !== undefined &&
      replyField !== reply.field
    )
      reject(
        "message-correlation-changed",
        `Message ${name} already uses a different correlation field`,
        reply.elementId,
      );
    const nextOwner =
      owner ??
      (start === undefined
        ? undefined
        : {
            targetNamespace: model.targetNamespace,
            processId: model.processId,
          });
    const nextReplyField = replyField ?? reply?.field;
    if (
      registered === undefined ||
      nextOwner !== owner ||
      nextReplyField !== replyField
    )
      writes.push({
        key: registryKey(type),
        registration: {
          signature: contractSignature,
          ...(nextOwner === undefined ? {} : { owner: nextOwner }),
          ...(nextReplyField === undefined
            ? {}
            : { replyField: nextReplyField }),
        },
      });
  }
  return { diagnostics, writes };
});

export const checkMessageContracts = (
  tx: StorageTransaction,
  model: BpmnModel,
) => inspect(tx, model).pipe(Effect.map(({ diagnostics }) => diagnostics));

export const registerMessageContracts = Effect.fn("Messages.registerContracts")(
  function* (tx: StorageTransaction, model: BpmnModel) {
    const { diagnostics, writes } = yield* inspect(tx, model);
    if (diagnostics.length > 0)
      throw new TypeError("Cannot register conflicting message contracts");
    for (const { key, registration } of writes)
      yield* tx.put("message-contracts", key, registration);
  },
);
