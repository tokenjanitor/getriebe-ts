import {
  decodeProcessData,
  type ProcessData,
  type ScalarKind,
  ValueError,
} from "./index.js";

export interface MessageType {
  readonly namespace: string;
  readonly id: string;
}

export interface MessageField {
  readonly kind: ScalarKind;
  readonly required: boolean;
}

export interface MessageContract {
  readonly type: MessageType;
  readonly fields: Readonly<Record<string, MessageField>>;
}

export interface MessageBinding {
  readonly field: string;
  readonly target: string;
}

export function messageTypeKey({ namespace, id }: MessageType): string {
  return JSON.stringify([namespace, id]);
}

export function decodeMessagePayload(
  contract: MessageContract,
  payload: unknown,
): ProcessData {
  const fields = Object.entries(contract.fields);
  const values = decodeProcessData(
    Object.fromEntries(fields.map(([name, { kind }]) => [name, kind])),
    payload,
  );
  for (const [name, { required }] of fields) {
    if (required && !Object.hasOwn(values, name))
      throw new ValueError("invalid_value", `Missing message field: ${name}`);
  }
  return values;
}

export function bindMessagePayload(
  values: ProcessData,
  bindings: readonly MessageBinding[],
): ProcessData {
  return Object.fromEntries(
    bindings.flatMap(({ field, target }) =>
      Object.hasOwn(values, field) ? [[target, values[field]]] : [],
    ),
  );
}
