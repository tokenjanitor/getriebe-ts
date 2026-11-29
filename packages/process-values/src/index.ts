import Big from "big.js";

export const MIN_UTC_TIMESTAMP_MS = -62_135_596_800_000;
export const MAX_UTC_TIMESTAMP_MS = 253_402_300_799_999;
export const MAX_TIMER_DURATION_MS =
  MAX_UTC_TIMESTAMP_MS - MIN_UTC_TIMESTAMP_MS;

export type ScalarKind = "string" | "boolean" | "long" | "decimal";
export type ValueKind = ScalarKind | "string-list" | "boolean-list";
declare const validNumber: unique symbol;
export type LongValue = Readonly<{
  kind: "long";
  value: bigint;
  [validNumber]: true;
}>;
export type DecimalValue = Readonly<{
  kind: "decimal";
  value: string;
  [validNumber]: true;
}>;
export type NumericValue = LongValue | DecimalValue;
export type ProcessValue =
  | NumericValue
  | Readonly<{ kind: "string"; value: string }>
  | Readonly<{ kind: "boolean"; value: boolean }>
  | Readonly<{ kind: "string-list"; value: readonly string[] }>
  | Readonly<{ kind: "boolean-list"; value: readonly boolean[] }>;
export type EncodedProcessValue =
  | string
  | boolean
  | readonly string[]
  | readonly boolean[];
export type ProcessData = Readonly<Partial<Record<string, ProcessValue>>>;

export type ValueErrorCode =
  | "invalid_value"
  | "out_of_range"
  | "division_by_zero"
  | "inexact_division";

export class ValueError extends Error {
  readonly code: ValueErrorCode;

  constructor(code: ValueErrorCode, message: string) {
    super(message);
    this.name = "ValueError";
    this.code = code;
  }
}

export const LONG_MIN = -(2n ** 63n);
export const LONG_MAX = 2n ** 63n - 1n;
export const DECIMAL_INTEGER_DIGITS = 128;
export const DECIMAL_SCALE = 128;

const NUMERIC_INPUT_LENGTH = 1024;
const ExactDecimal = Big();
ExactDecimal.strict = true;
ExactDecimal.DP = DECIMAL_SCALE;
ExactDecimal.RM = ExactDecimal.roundDown;

function numericLexical(input: unknown): string {
  if (typeof input !== "string") {
    throw new ValueError("invalid_value", "Numbers must be encoded as strings");
  }
  if (input.length > NUMERIC_INPUT_LENGTH) {
    throw new ValueError(
      "out_of_range",
      "Numeric input exceeds the lexical length limit",
    );
  }
  return input.replace(/^[\t\n\r ]+|[\t\n\r ]+$/gu, "");
}

export function longValue(value: bigint): LongValue {
  if (value < LONG_MIN || value > LONG_MAX) {
    throw new ValueError(
      "out_of_range",
      "Value is outside the signed 64-bit long range",
    );
  }
  return { kind: "long", value } as LongValue;
}

function boundedDecimal(value: Big): DecimalValue {
  const text = value.toFixed();
  const [integer = "", fraction = ""] = text.replace(/^-/, "").split(".");
  if (
    integer.length > DECIMAL_INTEGER_DIGITS ||
    fraction.length > DECIMAL_SCALE
  ) {
    throw new ValueError(
      "out_of_range",
      "Decimal exceeds the supported magnitude or scale",
    );
  }
  return { kind: "decimal", value: text } as DecimalValue;
}

export function decodeProcessValue<K extends ValueKind>(
  kind: K,
  input: unknown,
): Extract<ProcessValue, { kind: K }>;
export function decodeProcessValue(
  kind: ValueKind,
  input: unknown,
): ProcessValue {
  switch (kind) {
    case "long": {
      const text = numericLexical(input);
      if (!/^[+-]?[0-9]+$/u.test(text)) {
        throw new ValueError(
          "invalid_value",
          "Expected an XML Schema long lexical value",
        );
      }
      return longValue(BigInt(text));
    }
    case "decimal": {
      const text = numericLexical(input);
      if (!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/u.test(text)) {
        throw new ValueError(
          "invalid_value",
          "Expected an XML Schema decimal lexical value",
        );
      }
      return boundedDecimal(new ExactDecimal(text.replace(/^\+/, "")));
    }
    case "string":
      if (typeof input === "string") return { kind, value: input };
      throw new ValueError("invalid_value", "Expected a string");
    case "boolean":
      if (typeof input === "boolean") return { kind, value: input };
      throw new ValueError("invalid_value", "Expected a boolean");
    case "string-list":
      return { kind, value: decodeList(input, "string") };
    case "boolean-list":
      return { kind, value: decodeList(input, "boolean") };
  }
}

function decodeList<K extends "string" | "boolean">(
  input: unknown,
  itemKind: K,
): readonly (K extends "string" ? string : boolean)[];
function decodeList(
  input: unknown,
  itemKind: "string" | "boolean",
): readonly (string | boolean)[] {
  if (!Array.isArray(input))
    throw new ValueError("invalid_value", `Expected a ${itemKind} list`);
  const values: readonly unknown[] = input;
  return Object.freeze(
    Array.from(values, (value) => decodeProcessValue(itemKind, value).value),
  );
}

export function encodeProcessValue(value: ProcessValue): EncodedProcessValue {
  return value.kind === "long" ? value.value.toString() : value.value;
}

export function decodeProcessData(
  fields: Readonly<Record<string, ValueKind>>,
  input: unknown,
): ProcessData {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ValueError(
      "invalid_value",
      "Expected an object containing process values",
    );
  }

  const values: [string, ProcessValue][] = [];
  for (const [name, value] of Object.entries(input)) {
    const kind = Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (kind === undefined) {
      throw new ValueError("invalid_value", `Unknown process field: ${name}`);
    }
    values.push([name, decodeProcessValue(kind, value)]);
  }
  return Object.fromEntries(values);
}

type NumericOperation = "add" | "subtract" | "multiply" | "divide";
export type DecimalRounding = "HALF_UP" | "HALF_EVEN";

function asDecimal(value: NumericValue): Big {
  return new ExactDecimal(value.value.toString());
}

function calculateLong(
  operation: NumericOperation,
  a: bigint,
  b: bigint,
): LongValue {
  switch (operation) {
    case "add":
      return longValue(a + b);
    case "subtract":
      return longValue(a - b);
    case "multiply":
      return longValue(a * b);
    case "divide":
      if (b === 0n)
        throw new ValueError("division_by_zero", "Cannot divide by zero");
      if (a % b !== 0n) {
        throw new ValueError(
          "inexact_division",
          "Long division requires an integral quotient",
        );
      }
      return longValue(a / b);
  }
}

export function calculate(
  operation: NumericOperation,
  left: NumericValue,
  right: NumericValue,
): NumericValue {
  if (left.kind === "long" && right.kind === "long") {
    return calculateLong(operation, left.value, right.value);
  }
  const a = asDecimal(left);
  const b = asDecimal(right);
  switch (operation) {
    case "add":
      return boundedDecimal(a.plus(b));
    case "subtract":
      return boundedDecimal(a.minus(b));
    case "multiply":
      return boundedDecimal(a.times(b));
    case "divide": {
      if (b.eq("0"))
        throw new ValueError("division_by_zero", "Cannot divide by zero");
      const quotient = a.div(b);
      if (!quotient.times(b).eq(a)) {
        throw new ValueError(
          "inexact_division",
          "No exact quotient at the supported decimal scale",
        );
      }
      return boundedDecimal(quotient);
    }
  }
}

export function divideRounded(
  left: NumericValue,
  right: NumericValue,
  scale: number,
  mode: DecimalRounding,
): DecimalValue {
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > DECIMAL_SCALE) {
    throw new ValueError(
      "out_of_range",
      "Rounding scale is outside the supported range",
    );
  }
  if (mode !== "HALF_UP" && mode !== "HALF_EVEN") {
    throw new ValueError("invalid_value", "Unsupported rounding mode");
  }
  const RoundedDecimal = Big();
  RoundedDecimal.strict = true;
  RoundedDecimal.DP = scale;
  RoundedDecimal.RM = mode === "HALF_UP" ? Big.roundHalfUp : Big.roundHalfEven;
  const divisor = new RoundedDecimal(right.value.toString());
  if (divisor.eq("0"))
    throw new ValueError("division_by_zero", "Cannot divide by zero");
  return boundedDecimal(new RoundedDecimal(left.value.toString()).div(divisor));
}

export function compareNumbers(
  left: NumericValue,
  right: NumericValue,
): -1 | 0 | 1 {
  return asDecimal(left).cmp(asDecimal(right));
}

export {
  bindMessagePayload,
  decodeMessagePayload,
  type MessageBinding,
  type MessageContract,
  type MessageField,
  type MessageType,
  messageTypeKey,
} from "./message.js";
