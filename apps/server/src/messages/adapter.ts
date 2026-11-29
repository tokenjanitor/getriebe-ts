import type { BpmnModel } from "@getriebe/bpmn";
import { bpmnNodes } from "@getriebe/bpmn";
import {
  type MessageContract,
  type MessageField,
  type MessageType,
  messageTypeKey,
  type ProcessData,
  type ProcessValue,
} from "@getriebe/process-values";
import { Context, Effect } from "effect";

type Fields = MessageContract["fields"];

export interface OutgoingMessage {
  readonly dispatchId: string;
  readonly messageId: string;
  readonly message: MessageType;
  readonly recipientAccountId: string;
}

export type TransportDecision =
  | { readonly status: "accepted"; readonly reference: string }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "unknown" };

export interface MessageAdapter {
  readonly message: MessageContract;
  readonly recipientField: string;
  readonly recipientAccounts: ReadonlyMap<string, string>;
  readonly submit: (
    delivery: OutgoingMessage,
    payload: ProcessData,
  ) => Effect.Effect<TransportDecision, unknown>;
  readonly verifyAcceptance?: (
    delivery: OutgoingMessage,
    reference: string,
  ) => Effect.Effect<boolean, unknown>;
}

type FieldValue<F extends MessageField> = Extract<
  ProcessValue,
  { kind: F["kind"] }
>;
type MessageValues<F extends Fields> = {
  readonly [K in keyof F as F[K]["required"] extends true
    ? K
    : never]: FieldValue<F[K]>;
} & {
  readonly [K in keyof F as F[K]["required"] extends true
    ? never
    : K]?: FieldValue<F[K]>;
};

export function defineMessageAdapter<const F extends Fields>(
  binding: {
    readonly message: { readonly type: MessageType; readonly fields: F };
    readonly recipientField: Extract<keyof F, string>;
    readonly recipientAccounts: ReadonlyMap<string, string>;
    readonly verifyAcceptance?: NonNullable<MessageAdapter["verifyAcceptance"]>;
  },
  submit: (
    delivery: OutgoingMessage,
    payload: MessageValues<F>,
  ) => Effect.Effect<TransportDecision, unknown>,
): MessageAdapter {
  const recipient = binding.message.fields[binding.recipientField];
  if (!recipient?.required || recipient.kind !== "string")
    throw new TypeError(
      "A transport recipient must use a required string message field",
    );
  return {
    ...binding,
    message: structuredClone(binding.message),
    recipientAccounts: new Map(binding.recipientAccounts),
    submit: (delivery, payload) =>
      Effect.suspend(() => submit(delivery, payload as MessageValues<F>)),
  };
}

export const MessageAdapters = Context.Reference<
  ReadonlyMap<string, MessageAdapter>
>("getriebe/server/MessageAdapters", { defaultValue: () => new Map() });

export function configureMessageAdapters(
  adapters: readonly MessageAdapter[] = [],
) {
  const configured = new Map<string, MessageAdapter>();
  for (const adapter of adapters) {
    const key = messageTypeKey(adapter.message.type);
    if (configured.has(key))
      throw new TypeError(`Duplicate message adapter ${key}`);
    configured.set(key, adapter);
  }
  return configured;
}

export function messageFieldsMatch(left: Fields, right: Fields): boolean {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(
      ([field, spec]) =>
        Object.hasOwn(right, field) &&
        right[field]?.kind === spec.kind &&
        right[field]?.required === spec.required,
    )
  );
}

export function checkMessageAdapters(
  model: BpmnModel,
  adapters: ReadonlyMap<string, MessageAdapter>,
) {
  return [...bpmnNodes(model)].flatMap((node) => {
    if (node.kind !== "sendTask") return [];
    const adapter = adapters.get(messageTypeKey(node.message.type));
    if (
      adapter !== undefined &&
      messageFieldsMatch(node.message.fields, adapter.message.fields)
    )
      return [];
    return [
      {
        severity: "error" as const,
        code: "missing-message-adapter",
        elementId: node.id,
        message: `Expected a transport adapter for {${node.message.type.namespace}}${node.message.type.id} with the same payload contract`,
      },
    ];
  });
}
