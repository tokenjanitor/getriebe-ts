import { randomUUID } from "node:crypto";
import type { BpmnCapability } from "@getriebe/bpmn";
import {
  decodeMessagePayload,
  type MessageType,
  messageTypeKey,
  ValueError,
} from "@getriebe/process-values";
import { Clock, Data, Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import { driveInstance, InvalidStartData } from "../instances/execution.ts";
import {
  getProcessInstance,
  saveProcessInstance,
} from "../instances/repository.ts";
import { persistStartedInstance } from "../instances/start-instance.ts";
import {
  getModelByIdentity,
  getModelVersion,
  listModelVersions,
  newestStartableVersion,
} from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { correlateReply, saveDispatch } from "./dispatch.ts";
import {
  digest,
  type MessageDelivery,
  type MessageReceipt,
  readReceipt,
  saveReceipt,
} from "./receipts.ts";
import { getMessageRegistration } from "./registry.ts";

export type MessageSenderGrants = ReadonlyMap<string, readonly MessageType[]>;

export interface MessagePermissions {
  allows(senderId: string, message: MessageType): boolean;
}

export function messagePermissions(
  grants: MessageSenderGrants | undefined,
): MessagePermissions {
  const permissions = new Map(
    Array.from(
      grants ?? [],
      ([sender, types]) =>
        [sender, new Set(types.map(messageTypeKey))] as const,
    ),
  );
  return {
    allows: (senderId, message) =>
      permissions.get(senderId)?.has(messageTypeKey(message)) === true,
  };
}

export class MessageForbidden extends Data.TaggedError("MessageForbidden") {}
export class MessageReceiptNotFound extends Data.TaggedError(
  "MessageReceiptNotFound",
) {}
export class MessageStartNotFound extends Data.TaggedError(
  "MessageStartNotFound",
) {}
export class MessageDeliveryConflict extends Data.TaggedError(
  "MessageDeliveryConflict",
) {}

export class UnknownMessageCorrelation extends Data.TaggedError(
  "UnknownMessageCorrelation",
) {}
export class ConfirmationAlreadyReceived extends Data.TaggedError(
  "ConfirmationAlreadyReceived",
) {}
export class MessageCorrelationClosed extends Data.TaggedError(
  "MessageCorrelationClosed",
) {}

export const getMessageReceipt = Effect.fn("Messages.getReceipt")(function* (
  tx: StorageTransaction,
  sender: Account,
  permissions: MessagePermissions,
  receiptId: string,
) {
  const stored = yield* readReceipt(tx, receiptId);
  if (stored === undefined || stored.senderId !== sender.id)
    return yield* new MessageReceiptNotFound();
  if (!permissions.allows(sender.id, stored.receipt.message))
    return yield* new MessageForbidden();
  return stored.receipt;
});

export const receiveMessage = Effect.fn("Messages.receive")(function* (
  tx: StorageTransaction,
  sender: Account,
  permissions: MessagePermissions,
  delivery: typeof MessageDelivery.Type,
  capabilities: ReadonlySet<BpmnCapability>,
) {
  const { message, messageId, payload } = delivery;
  if (!permissions.allows(sender.id, message))
    return yield* new MessageForbidden();

  const deliveryKey = digest([sender.id, messageId]);
  const fingerprint = digest([
    messageTypeKey(message),
    Object.keys(payload)
      .sort()
      .map((name) => [name, payload[name]]),
  ]);
  const existing = yield* tx.get("message-deliveries", deliveryKey);
  if (existing !== undefined) {
    if (typeof existing !== "string")
      throw new TypeError("Invalid stored delivery reference");
    const stored = yield* readReceipt(tx, existing);
    if (
      stored?.senderId !== sender.id ||
      stored.receipt.messageId !== messageId
    )
      throw new TypeError(
        "Stored delivery reference does not match its receipt",
      );
    if (stored.fingerprint !== fingerprint)
      return yield* new MessageDeliveryConflict();
    return stored.receipt;
  }

  const registration = yield* getMessageRegistration(tx, message);
  if (registration?.replyField !== undefined)
    return yield* receiveReply(
      tx,
      sender,
      delivery,
      registration.replyField,
      deliveryKey,
      fingerprint,
    );
  if (registration?.owner === undefined)
    return yield* new MessageStartNotFound();
  const model = yield* getModelByIdentity(tx, registration.owner);
  if (model === undefined)
    throw new TypeError("Registered message start has no process series");
  const version = newestStartableVersion(
    yield* listModelVersions(tx, model),
    capabilities,
  );
  if (
    version === undefined ||
    !version.definition.nodes.some(
      (node) =>
        node.kind === "messageStart" &&
        messageTypeKey(node.message.type) === messageTypeKey(message),
    )
  )
    return yield* new MessageStartNotFound();

  const instance = yield* persistStartedInstance(
    tx,
    sender,
    version,
    payload,
    message,
  );
  const receipt: typeof MessageReceipt.Type = {
    receiptId: randomUUID(),
    status: "started",
    message,
    messageId,
    modelId: instance.modelId,
    versionId: instance.versionId,
    instanceId: instance.id,
    receivedAt: instance.createdAt,
  };
  yield* saveReceipt(tx, { receipt, senderId: sender.id, fingerprint });
  yield* tx.put("message-deliveries", deliveryKey, receipt.receiptId);
  return receipt;
});

const receiveReply = Effect.fn("Messages.receiveReply")(function* (
  tx: StorageTransaction,
  sender: Account,
  delivery: typeof MessageDelivery.Type,
  correlationField: string,
  deliveryKey: string,
  fingerprint: string,
) {
  const { message, messageId, payload } = delivery;
  const correlation = Object.hasOwn(payload, correlationField)
    ? payload[correlationField]
    : undefined;
  if (typeof correlation !== "string" || correlation.trim() === "")
    return yield* new InvalidStartData({
      reason: "Expected a nonempty string correlation field",
    });
  const dispatch = yield* correlateReply(tx, message, correlation);
  if (dispatch === undefined) return yield* new UnknownMessageCorrelation();
  if (dispatch.recipientAccountId !== sender.id)
    return yield* new MessageForbidden();
  yield* Effect.try({
    try: () => decodeMessagePayload(dispatch.reply, payload),
    catch: (cause) => {
      if (cause instanceof ValueError)
        return new InvalidStartData({ reason: cause.message });
      throw cause;
    },
  });
  if (dispatch.resolution?.kind === "cancelled")
    return yield* new MessageCorrelationClosed();
  if (dispatch.receiptId !== undefined)
    return yield* new ConfirmationAlreadyReceived();
  const late = dispatch.resolution?.kind === "timeout";
  if (dispatch.closed && !late) return yield* new MessageCorrelationClosed();
  const instance = yield* getProcessInstance(tx, dispatch.instanceId);
  const version = yield* getModelVersion(tx, dispatch.versionId);
  if (instance === undefined || version === undefined)
    throw new TypeError("Reply has no bound process instance");
  if (instance.status !== "active" && !late)
    return yield* new MessageCorrelationClosed();

  const receipt: typeof MessageReceipt.Type = {
    receiptId: randomUUID(),
    status: late ? "late" : "buffered",
    message,
    messageId,
    modelId: instance.modelId,
    versionId: instance.versionId,
    instanceId: instance.id,
    dispatchId: dispatch.id,
    receivedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
  };
  yield* saveReceipt(tx, { receipt, senderId: sender.id, fingerprint });
  yield* tx.put("message-deliveries", deliveryKey, receipt.receiptId);
  yield* saveDispatch(tx, {
    ...dispatch,
    receiptId: receipt.receiptId,
    ...(late ? {} : { replyPayload: payload }),
  });
  if (late) return receipt;
  const progressed = yield* driveInstance(tx, instance, version);
  yield* saveProcessInstance(tx, progressed);
  const stored = yield* readReceipt(tx, receipt.receiptId);
  if (stored === undefined)
    throw new TypeError("Persisted reply has no receipt");
  return stored.receipt;
});
