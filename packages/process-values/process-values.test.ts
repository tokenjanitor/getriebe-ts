import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculate,
  compareNumbers,
  DECIMAL_INTEGER_DIGITS,
  DECIMAL_SCALE,
  decodeProcessData,
  decodeProcessValue,
  divideRounded,
  encodeProcessValue,
  LONG_MAX,
  LONG_MIN,
  longValue,
} from "@getriebe/process-values";

const decimal = (value: string) => decodeProcessValue("decimal", value);

test("long supports the whole signed 64-bit range and uses lossless JSON strings", () => {
  for (const value of [LONG_MIN, LONG_MAX, 9_007_199_254_740_993n]) {
    const json = JSON.stringify(encodeProcessValue(longValue(value)));
    const input: unknown = JSON.parse(json);
    assert.equal(decodeProcessValue("long", input).value, value);
  }
  assert.equal(decodeProcessValue("long", "\t+00012\r\n").value, 12n);
  assert.throws(() => decodeProcessValue("long", "9223372036854775808"), {
    code: "out_of_range",
  });
  assert.throws(() => decodeProcessValue("long", 42), {
    code: "invalid_value",
  });
  assert.throws(
    () => calculate("divide", longValue(LONG_MIN), longValue(-1n)),
    {
      code: "out_of_range",
    },
  );
  assert.throws(() => calculate("divide", longValue(3n), longValue(2n)), {
    code: "inexact_division",
  });
});

test("typed JSON preserves absent fields and rejects invalid declarations or values", () => {
  const fields = {
    complete: "boolean",
    description: "string",
    amount: "decimal",
  } as const;
  const inputs: unknown = JSON.parse(
    '{"complete":false,"description":"","amount":" +001.23000 " }',
  );
  assert.deepEqual(decodeProcessData(fields, inputs), {
    amount: decimal("1.23"),
    complete: { kind: "boolean", value: false },
    description: { kind: "string", value: "" },
  });
  assert.deepEqual(decodeProcessData(fields, {}), {});
  assert.throws(() => decodeProcessData(fields, { amount: null }), {
    code: "invalid_value",
  });
  assert.throws(() => decodeProcessData(fields, { complete: "false" }), {
    code: "invalid_value",
  });
  assert.throws(() => decodeProcessData(fields, { toString: "field" }), {
    code: "invalid_value",
  });
});

test("decimals accept plain XML Schema forms and enforce magnitude and scale", () => {
  assert.equal(decimal("+000.0500").value, "0.05");
  assert.equal(decimal("-.5").value, "-0.5");
  assert.equal(decimal("2.").value, "2");
  assert.equal(decimal("-0.000").value, "0");
  assert.throws(() => decimal("1e2"), { code: "invalid_value" });
  const maxMagnitude = decimal("9".repeat(DECIMAL_INTEGER_DIGITS));
  assert.throws(() => calculate("add", maxMagnitude, longValue(1n)), {
    code: "out_of_range",
  });
  assert.equal(
    decimal(`0.${"0".repeat(DECIMAL_SCALE - 1)}1`).value.length,
    DECIMAL_SCALE + 2,
  );
  assert.throws(() => decimal(`0.${"0".repeat(DECIMAL_SCALE)}1`), {
    code: "out_of_range",
  });
});

test("numeric operations are exact, including mixed long and decimal values", () => {
  assert.deepEqual(
    calculate("add", decimal("0.1"), decimal("0.2")),
    decimal("0.3"),
  );
  assert.deepEqual(
    calculate("subtract", decimal("0.3"), decimal("0.2")),
    decimal("0.1"),
  );
  assert.deepEqual(
    calculate("multiply", decimal("-0.3"), decimal("0.2")),
    decimal("-0.06"),
  );
  assert.deepEqual(
    calculate("add", longValue(9_007_199_254_740_993n), decimal("0.01")),
    decimal("9007199254740993.01"),
  );
  assert.equal(compareNumbers(longValue(2n), decimal("2.00")), 0);
  assert.equal(compareNumbers(decimal("-5.2"), decimal("-5.1")), -1);
  assert.deepEqual(
    calculate("divide", longValue(1n), decimal("8")),
    decimal("0.125"),
  );
  assert.throws(() => calculate("divide", longValue(1n), decimal("3")), {
    code: "inexact_division",
  });
  assert.throws(() => calculate("divide", decimal("1"), decimal("0")), {
    code: "division_by_zero",
  });
});

test("rounding scale and tie-breaking are explicit and local to each call", () => {
  assert.deepEqual(
    divideRounded(decimal("-2.5"), longValue(1n), 0, "HALF_UP"),
    decimal("-3"),
  );
  assert.deepEqual(
    divideRounded(decimal("-2.5"), longValue(1n), 0, "HALF_EVEN"),
    decimal("-2"),
  );
  assert.deepEqual(
    divideRounded(longValue(1n), longValue(6n), 2, "HALF_EVEN"),
    decimal("0.17"),
  );
  assert.deepEqual(
    divideRounded(longValue(1n), longValue(6n), 3, "HALF_EVEN"),
    decimal("0.167"),
  );
  assert.throws(
    () => divideRounded(longValue(1n), longValue(2n), -1, "HALF_UP"),
    {
      code: "out_of_range",
    },
  );
  assert.throws(() => calculate("divide", decimal("1"), decimal("6")), {
    code: "inexact_division",
  });
});
