import assert from "node:assert/strict";
import { test } from "node:test";
import { compileExpression, EXPRESSION_LANGUAGE } from "@getriebe/expressions";
import {
  decodeProcessData,
  decodeProcessValue,
  type ValueKind,
} from "@getriebe/process-values";

const fields = {
  amount: "decimal",
  approved: "boolean",
  label: "string",
  attempts: "long",
} as const;
const compile = (source: string, expectedKind?: ValueKind) =>
  compileExpression({
    source,
    fields,
    language: EXPRESSION_LANGUAGE,
    ...(expectedKind === undefined ? {} : { expectedKind }),
  });

test("the BPMN boundary requires a declared supported language and expected result type", () => {
  for (const language of [
    undefined,
    "http://www.w3.org/1999/XPath",
    "https://www.omg.org/spec/DMN/20191111/FEEL/",
  ]) {
    assert.throws(
      () => compileExpression({ source: "true", language, fields }),
      { code: "unsupported_language" },
    );
  }
  assert.throws(() => compile("amount", "boolean"), { code: "wrong_type" });
  assert.throws(() => compile("amount > label"), { code: "wrong_type" });
  assert.throws(() => compile("attempts + true"), { code: "wrong_type" });
  assert.throws(() => compile("false and missing"), { code: "unknown_field" });
});

test("parsing rejects recoverable errors and syntax outside the dialect", () => {
  assert.throws(() => compile("1 +"), { code: "invalid_syntax" });
  assert.throws(() => compile("amount.field"), { code: "unsupported_syntax" });
  assert.throws(() => compile("now()"), { code: "unsupported_syntax" });
  assert.throws(() => compile("1 ^ 2"), { code: "unsupported_syntax" });
  assert.throws(() => compile(" ".repeat(4097)), { code: "expression_limit" });
});

test("workflow conditions are typed, exact, and short-circuit", () => {
  const source =
    'not(approved) or (amount + 0.10 = 9007199254740993.11 and label = "a")';
  const condition = compile(source, "boolean");
  assert.deepEqual(
    condition.evaluate(decodeProcessData(fields, { approved: false })),
    {
      kind: "boolean",
      value: true,
    },
  );
  assert.deepEqual(
    condition.evaluate(
      decodeProcessData(fields, {
        approved: true,
        amount: "9007199254740993.01",
        label: "a",
      }),
    ),
    { kind: "boolean", value: true },
  );
  assert.throws(
    () => condition.evaluate(decodeProcessData(fields, { approved: true })),
    {
      code: "missing_value",
    },
  );
  assert.throws(
    () => condition.evaluate({ approved: { kind: "string", value: "false" } }),
    {
      code: "wrong_type",
    },
  );
  assert.deepEqual(
    compile('label = "é"').evaluate(
      decodeProcessData(fields, { label: "e\u0301" }),
    ),
    {
      kind: "boolean",
      value: false,
    },
  );
});

test("literal and evaluation errors stay distinct from false and rounded values", () => {
  assert.deepEqual(
    compile("-9223372036854775808").evaluate({}),
    decodeProcessValue("long", "-9223372036854775808"),
  );
  assert.throws(() => compile("9223372036854775808"), { code: "out_of_range" });
  assert.throws(() => compile("9223372036854775807 + 1").evaluate({}), {
    code: "out_of_range",
  });
  assert.throws(() => compile("1 / 2").evaluate({}), {
    code: "inexact_division",
  });
  assert.throws(() => compile("1.0 / 3").evaluate({}), {
    code: "inexact_division",
  });
  assert.throws(() => compile("1.0 / 0").evaluate({}), {
    code: "division_by_zero",
  });
  assert.deepEqual(
    compile("round_div_half_up(-2.5, 1, 0)").evaluate({}),
    decodeProcessValue("decimal", "-3"),
  );
  assert.deepEqual(
    compile("round_div_half_even(-2.5, 1, 0)").evaluate({}),
    decodeProcessValue("decimal", "-2"),
  );
  assert.deepEqual(
    compile("round_div_half_even(1, 8, 2)").evaluate({}),
    decodeProcessValue("decimal", "0.12"),
  );
  assert.throws(() => compile("round_div_half_up(1, 3, 129)").evaluate({}), {
    code: "expression_limit",
  });
});
