import { randomUUID } from "node:crypto";
import {
  type BpmnMessageCatch,
  type BpmnSendTask,
  findBpmnNode,
} from "@getriebe/bpmn";
import {
  decodeMessagePayload,
  type MessageType,
  messageTypeKey,
} from "@getriebe/process-values";
import type {
  Workflow,
  WorkflowActivity,
  WorkflowInstance,
} from "@getriebe/workflow";
import { Clock, Data, Effect, Schema } from "effect";
import { activityData, applyResult, canonicalData } from "../instances/data.ts";
import type { ProcessInstance } from "../instances/repository.ts";
import type { StoredModelVersion } from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { MessageAdapters, messageFieldsMatch } from "./adapter.ts";
import { digest, MessageIdentity, readReceipt } from "./receipts.ts";

const Payload = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Boolean, Schema.String]),
);
const decodePayload = Schema.decodeUnknownSync(Payload);
const Fields = Schema.Record(
  Schema.String,
  Schema.Struct({
    kind: Schema.Literals(["string", "boolean", "long", "decimal"]),
    required: Schema.Boolean,
  }),
);

const dispatchStates = [
  "queued",
  "submitting",
  "accepted",
  "failed",
  "unknown",
  "withdrawn",
] as const;
const DispatchStatus = Schema.Literals(dispatchStates);

export const Dispatch = Schema.Struct({
  id: Schema.String,
  message: MessageIdentity,
  recipientAccountId: Schema.String,
  messageId: Schema.String,
  instanceId: Schema.String,
  versionId: Schema.String,
  activityId: Schema.String,
  scopeExecutionId: Schema.optionalKey(Schema.String),
  catchNodeId: Schema.String,
  payload: Payload,
  fields: Fields,
  reply: Schema.Struct({ type: MessageIdentity, fields: Fields }),
  attempt: Schema.Int,
  openedAt: Schema.String,
  status: DispatchStatus,
  history: Schema.Array(
    Schema.Struct({
      at: Schema.String,
      attempt: Schema.Int,
      status: DispatchStatus,
      detail: Schema.optionalKey(Schema.String),
      actorId: Schema.optionalKey(Schema.String),
    }),
  ),
  closed: Schema.Boolean,
  correlation: Schema.optionalKey(Schema.String),
  resolution: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(["message", "timeout", "cancelled"]),
      at: Schema.String,
      activityId: Schema.optionalKey(Schema.String),
    }),
  ),
  detail: Schema.optionalKey(Schema.String),
  acceptance: Schema.optionalKey(Schema.String),
  receiptId: Schema.optionalKey(Schema.String),
  replyPayload: Schema.optionalKey(Payload),
});
export type Dispatch = typeof Dispatch.Type;
const decodeDispatch = Schema.decodeUnknownSync(Dispatch);
const namespace = "message-dispatches";

export const getDispatch = Effect.fn("Messages.getDispatch")(function* (
  tx: StorageTransaction,
  id: string,
) {
  const record = yield* tx.get(namespace, id);
  return record === undefined ? undefined : decodeDispatch(record);
});

export const listDispatches = Effect.fn("Messages.listDispatches")(function* (
  tx: StorageTransaction,
) {
  return (yield* tx.list(namespace)).map(({ value }) => decodeDispatch(value));
});

export const saveDispatch = (tx: StorageTransaction, entry: Dispatch) =>
  tx.put(namespace, entry.id, {
    ...entry,
    message: { ...entry.message },
    reply: { type: { ...entry.reply.type }, fields: entry.reply.fields },
  });

const lookupDispatch = Effect.fn("Messages.lookupDispatch")(function* (
  tx: StorageTransaction,
  index: string,
  key: string,
) {
  const id = yield* tx.get(index, key);
  if (id === undefined) return undefined;
  if (typeof id !== "string")
    throw new TypeError("Invalid message dispatch index");
  const dispatch = yield* getDispatch(tx, id);
  if (!dispatch) throw new TypeError("Message dispatch index has no dispatch");
  return dispatch;
});

const replyKey = (type: MessageType, correlation: string) =>
  digest([messageTypeKey(type), correlation]);
export const correlateReply = (
  tx: StorageTransaction,
  type: MessageType,
  correlation: string,
) => lookupDispatch(tx, "message-correlation", replyKey(type, correlation));

const catchKey = (instanceId: string, nodeId: string, scopeId?: string) =>
  digest([instanceId, nodeId, scopeId]);

export class MessageDispatchRejected extends Data.TaggedError(
  "MessageDispatchRejected",
)<{
  readonly kind:
    | "missing-message-adapter"
    | "unknown-message-recipient"
    | "duplicate-message-correlation"
    | "message-exchange-already-open"
    | "invalid-message-correlation";
  readonly nodeId: string;
}> {}

export const openDispatch = Effect.fn("Messages.openDispatch")(function* (
  tx: StorageTransaction,
  process: ProcessInstance,
  definingVersion: StoredModelVersion,
  instance: WorkflowInstance,
  activity: WorkflowActivity,
  node: BpmnSendTask,
) {
  const activation = digest([process.id, activity.id]);
  if (yield* tx.get("message-dispatch-activation", activation)) return;
  const adapter = (yield* MessageAdapters).get(
    messageTypeKey(node.message.type),
  );
  const reject = (kind: MessageDispatchRejected["kind"]) =>
    new MessageDispatchRejected({ kind, nodeId: node.id });
  if (
    !adapter ||
    !messageFieldsMatch(node.message.fields, adapter.message.fields)
  )
    return yield* reject("missing-message-adapter");
  const exchange = definingVersion.definition.messageExchanges?.find(
    ({ sendTaskId }) => sendTaskId === node.id,
  );
  if (!exchange)
    throw new TypeError("Send Task has no corresponding Message Catch Event");
  const catcher = findBpmnNode(
    definingVersion.definition,
    exchange.catchEventId,
  );
  if (catcher?.kind !== "messageCatch")
    throw new TypeError("Normalized Message Catch Event is missing");
  const data = activityData(process, instance, activity.scopeExecutionId);
  const payload = Object.fromEntries(
    node.inputs.flatMap(({ name, source }) => {
      const value = Object.hasOwn(data, source) ? data[source] : undefined;
      return value === undefined ? [] : [[name, value]];
    }),
  );
  const typed = decodeMessagePayload(node.message, payload);
  const encoded = canonicalData(typed);
  const correlation = typed[exchange.outgoingField];
  if (correlation?.kind !== "string" || correlation.value.trim() === "")
    return yield* reject("invalid-message-correlation");
  const recipient = typed[adapter.recipientField];
  const recipientAccountId =
    recipient?.kind === "string"
      ? adapter.recipientAccounts.get(recipient.value)
      : undefined;
  if (recipientAccountId === undefined)
    return yield* reject("unknown-message-recipient");
  const key = replyKey(catcher.message.type, correlation.value);
  const businessKey = digest([
    definingVersion.definition.targetNamespace,
    exchange.keyId,
    correlation.value,
  ]);
  if (
    (yield* tx.get("message-correlation", key)) !== undefined ||
    (yield* tx.get("message-business-key", businessKey)) !== undefined
  )
    return yield* reject("duplicate-message-correlation");
  const catchNodeId = activity.nodeId.slice(0, -node.id.length) + catcher.id;
  const catchIndex = catchKey(
    process.id,
    catchNodeId,
    activity.scopeExecutionId,
  );
  const existing = yield* lookupDispatch(
    tx,
    "message-catch-exchange",
    catchIndex,
  );
  if (existing !== undefined && !existing.closed)
    return yield* reject("message-exchange-already-open");
  const openedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const dispatch = {
    id: randomUUID(),
    messageId: randomUUID(),
    message: node.message.type,
    recipientAccountId,
    instanceId: process.id,
    versionId: process.versionId,
    activityId: activity.id,
    catchNodeId,
    ...(activity.scopeExecutionId === undefined
      ? {}
      : { scopeExecutionId: activity.scopeExecutionId }),
    payload: decodePayload(encoded),
    fields: node.message.fields,
    reply: catcher.message,
    attempt: 1,
    status: "queued",
    closed: false,
    correlation: correlation.value,
    openedAt,
    history: [{ at: openedAt, attempt: 1, status: "queued" }],
  } satisfies Dispatch;
  yield* saveDispatch(tx, dispatch);
  yield* tx.put("message-dispatch-activation", activation, dispatch.id);
  yield* tx.put("message-correlation", key, dispatch.id);
  yield* tx.put("message-business-key", businessKey, dispatch.id);
  yield* tx.put("message-catch-exchange", catchIndex, dispatch.id);
});

export const prepareBufferedReply = Effect.fn("Messages.prepareBufferedReply")(
  function* (
    tx: StorageTransaction,
    record: ProcessInstance,
    workflow: Workflow,
    instance: WorkflowInstance,
    activity: WorkflowActivity,
    node: BpmnMessageCatch,
    preparedDispatches: ReadonlyMap<string, unknown>,
  ) {
    const dispatch = yield* lookupDispatch(
      tx,
      "message-catch-exchange",
      catchKey(record.id, activity.nodeId, activity.scopeExecutionId),
    );
    if (
      dispatch === undefined ||
      dispatch.closed ||
      preparedDispatches.has(dispatch.id) ||
      dispatch.receiptId === undefined ||
      dispatch.replyPayload === undefined
    )
      return undefined;
    const stored = yield* readReceipt(tx, dispatch.receiptId);
    if (stored === undefined || stored.receipt.status !== "buffered")
      throw new TypeError("Reply payload has no pending receipt");
    const outputs = node.bindings.flatMap(({ field, target }) => {
      const spec = node.message.fields[field];
      return spec === undefined ||
        !Object.hasOwn(dispatch.replyPayload ?? {}, field)
        ? []
        : [{ name: field, kind: spec.kind, target }];
    });
    const after = workflow.completeActivity(instance, activity.id).instance;
    const progressed = applyResult(
      record,
      outputs,
      dispatch.replyPayload,
      workflow,
      after,
      activity.scopeExecutionId,
    );
    const { replyPayload: _, ...completed } = dispatch;
    const resolved = {
      ...completed,
      closed: true,
      resolution: {
        kind: "message",
        at: new Date(yield* Clock.currentTimeMillis).toISOString(),
        activityId: activity.id,
      },
    } satisfies Dispatch;
    const persist = Effect.gen(function* () {
      yield* saveDispatch(tx, resolved);
      if (activity.dueAt !== undefined)
        yield* tx.timers?.removeWorkflow(record.id, activity.id) ?? Effect.void;
      yield* tx.put("message-receipts", stored.receipt.receiptId, {
        ...stored,
        receipt: { ...stored.receipt, status: "consumed" },
      });
    });
    return { dispatchId: dispatch.id, progressed, persist };
  },
);

export const transitionDispatch = Effect.fn("Messages.transitionDispatch")(
  function* (
    tx: StorageTransaction,
    dispatch: Dispatch,
    status: Dispatch["status"],
    options: {
      readonly detail?: string;
      readonly acceptance?: string;
      readonly actorId?: string;
    } = {},
  ) {
    const { detail, actorId, acceptance } = options;
    const { detail: _, ...before } = dispatch;
    const attempt =
      status === "queued" ? dispatch.attempt + 1 : dispatch.attempt;
    const at = new Date(yield* Clock.currentTimeMillis).toISOString();
    const next = {
      ...before,
      attempt,
      status,
      ...(detail === undefined ? {} : { detail }),
      ...(acceptance === undefined ? {} : { acceptance }),
      history: [
        ...dispatch.history,
        {
          at,
          attempt,
          status,
          ...(detail === undefined ? {} : { detail }),
          ...(actorId === undefined ? {} : { actorId }),
        },
      ],
    } satisfies Dispatch;
    yield* saveDispatch(tx, next);
    return next;
  },
);

export const selectMessageTimeout = Effect.fn("Messages.selectTimeout")(
  function* (
    tx: StorageTransaction,
    instanceId: string,
    activity: WorkflowActivity,
    at: string,
  ) {
    const dispatch = yield* lookupDispatch(
      tx,
      "message-catch-exchange",
      catchKey(instanceId, activity.nodeId, activity.scopeExecutionId),
    );
    if (
      dispatch === undefined ||
      dispatch.closed ||
      dispatch.receiptId !== undefined
    )
      throw new TypeError("Timed-out Message Catch Event has no open exchange");
    yield* saveDispatch(tx, {
      ...dispatch,
      closed: true,
      resolution: { kind: "timeout", at, activityId: activity.id },
    });
  },
);

export const closeExpiredExchanges = Effect.fn(
  "Messages.closeExpiredExchanges",
)(function* (
  tx: StorageTransaction,
  instanceId: string,
  execution: WorkflowInstance,
  at: string,
) {
  const activeScopes = new Set(execution.scopeExecutions.map(({ id }) => id));
  for (const dispatch of yield* listDispatches(tx)) {
    if (dispatch.instanceId !== instanceId || dispatch.closed) continue;
    if (
      execution.status === "running" &&
      (dispatch.scopeExecutionId === undefined ||
        activeScopes.has(dispatch.scopeExecutionId))
    )
      continue;
    const { replyPayload: _, ...closed } = dispatch;
    const next = {
      ...closed,
      closed: true,
      resolution: { kind: "cancelled", at },
    } satisfies Dispatch;
    if (dispatch.status === "accepted") yield* saveDispatch(tx, next);
    else yield* transitionDispatch(tx, next, "withdrawn");
    if (dispatch.receiptId === undefined) continue;
    const stored = yield* readReceipt(tx, dispatch.receiptId);
    if (stored?.receipt.status !== "buffered")
      throw new TypeError(
        "Closed exchange does not have the expected buffered receipt",
      );
    yield* tx.put("message-receipts", stored.receipt.receiptId, {
      ...stored,
      receipt: { ...stored.receipt, status: "cancelled" },
    });
  }
});
