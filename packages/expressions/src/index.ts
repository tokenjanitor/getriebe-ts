import {
  calculate,
  compareNumbers,
  DECIMAL_SCALE,
  decodeProcessData,
  decodeProcessValue,
  divideRounded,
  type EncodedProcessValue,
  encodeProcessValue,
  longValue,
  type NumericValue,
  type ProcessData,
  type ProcessValue,
  type ValueKind,
} from "@getriebe/process-values";
import type { SyntaxNode } from "@lezer/common";
import { parser } from "lezer-feel";
import { type DecimalInterval, decimalBoundary } from "./decision-cells.js";

export const EXPRESSION_LANGUAGE =
  "https://tokenjanitor.github.io/getriebe/languages/expression/v1";

export const EXPRESSION_SCRIPT_FORMAT =
  "application/vnd.getriebe.expression-v1";

export const JAVASCRIPT_SCRIPT_FORMAT = "text/javascript";

export interface ScriptEvaluator {
  readonly format: string;
  compile(
    source: string,
    inputs: Readonly<Record<string, ValueKind>>,
    output: ValueKind,
  ): (inputs: Readonly<Record<string, EncodedProcessValue>>) => unknown;
}

export const expressionScriptEvaluator: ScriptEvaluator = {
  format: EXPRESSION_SCRIPT_FORMAT,
  compile(source, inputs, output) {
    const expression = compileExpression({
      source,
      language: EXPRESSION_LANGUAGE,
      fields: inputs,
      expectedKind: output,
    });
    return (values) =>
      encodeProcessValue(
        expression.evaluate(decodeProcessData(inputs, values)),
      );
  },
};

export type ExpressionErrorCode =
  | "unsupported_language"
  | "invalid_syntax"
  | "unsupported_syntax"
  | "unknown_field"
  | "wrong_type"
  | "missing_value"
  | "expression_limit";

export class ExpressionError extends Error {
  readonly code: ExpressionErrorCode;
  readonly location: Readonly<{ from: number; to: number }> | undefined;
  constructor(
    code: ExpressionErrorCode,
    message: string,
    location?: { from: number; to: number },
  ) {
    super(message);
    this.name = "ExpressionError";
    this.code = code;
    this.location =
      location === undefined
        ? undefined
        : { from: location.from, to: location.to };
  }
}

interface Evaluator {
  readonly kind: ValueKind;
  evaluate(data: ProcessData): ProcessValue;
}

export interface CompiledExpression extends Evaluator {
  readonly referencedFields: readonly string[];
}
const MAX_SOURCE_LENGTH = 4096;
const MAX_TREE_NODES = 1024;
const MAX_DEPTH = 64;

function isNumericKind(kind: ValueKind): kind is NumericValue["kind"] {
  return kind === "long" || kind === "decimal";
}

function numeric(value: ProcessValue): NumericValue {
  if (value.kind === "long" || value.kind === "decimal") return value;
  throw new ExpressionError("wrong_type", "Expected a numeric operand");
}

function bool(value: ProcessValue): boolean {
  if (value.kind === "boolean") return value.value;
  throw new ExpressionError("wrong_type", "Expected a boolean operand");
}

function boolean(value: boolean): ProcessValue {
  return { kind: "boolean", value };
}

function constant(value: ProcessValue): Evaluator {
  return { kind: value.kind, evaluate: () => value };
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const nodes: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling)
    nodes.push(child);
  return nodes;
}

function comparison(op: string, order: number): boolean {
  switch (op) {
    case "=":
      return order === 0;
    case "!=":
      return order !== 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    default:
      throw new ExpressionError(
        "unsupported_syntax",
        "Unsupported comparison operator",
      );
  }
}

function parseExpression(source: string, language: string | undefined) {
  if (language !== EXPRESSION_LANGUAGE) {
    throw new ExpressionError(
      "unsupported_language",
      "This expression must declare the Getriebe expression language",
    );
  }
  if (source.length > MAX_SOURCE_LENGTH) {
    throw new ExpressionError(
      "expression_limit",
      "Source length exceeds the supported limit",
    );
  }
  const tree = parser.parse(source);
  const cursor = tree.cursor();
  let nodes = 0;
  do {
    if (cursor.type.isError) {
      throw new ExpressionError(
        "invalid_syntax",
        "Invalid expression syntax",
        cursor,
      );
    }
    if (++nodes > MAX_TREE_NODES) {
      throw new ExpressionError(
        "expression_limit",
        "Syntax tree exceeds the supported size",
      );
    }
  } while (cursor.next());
  return tree.topNode;
}

function stringLiteral(token: string, node: SyntaxNode): string {
  try {
    const value: unknown = JSON.parse(token);
    return decodeProcessValue("string", value).value;
  } catch {
    throw new ExpressionError(
      "unsupported_syntax",
      "String literals use JSON quoting and escapes",
      node,
    );
  }
}

export function compileResourceLookup(request: {
  readonly source: string;
  readonly language: string | undefined;
  readonly inputName: string;
}): Readonly<Record<string, string>> {
  const { source, language, inputName } = request;
  const root = parseExpression(source, language);
  const node = root.firstChild;
  const text = (entry: SyntaxNode) => source.slice(entry.from, entry.to);
  const [name, , parameters] = node ? childrenOf(node) : [];
  const [input, ...pairs] = parameters ? childrenOf(parameters) : [];
  if (
    node?.name !== "FunctionInvocation" ||
    name?.name !== "VariableName" ||
    text(name) !== "lookup" ||
    parameters?.name !== "PositionalParameters" ||
    input?.name !== "VariableName" ||
    text(input) !== inputName ||
    pairs.length < 2 ||
    pairs.length % 2 !== 0
  ) {
    throw new ExpressionError(
      "unsupported_syntax",
      `Expected lookup(${inputName}, "key", "resource", ...) with static string pairs`,
      root,
    );
  }
  const entries = new Map<string, string>();
  for (let index = 0; index < pairs.length; index += 2) {
    const key = pairs[index];
    const resource = pairs[index + 1];
    if (key?.name !== "StringLiteral" || resource?.name !== "StringLiteral") {
      throw new ExpressionError(
        "unsupported_syntax",
        "Lookup pairs must contain only string literals",
        key,
      );
    }
    const value = stringLiteral(text(key), key);
    if (entries.has(value))
      throw new ExpressionError(
        "unsupported_syntax",
        `Duplicate lookup key: ${JSON.stringify(value)}`,
        key,
      );
    entries.set(value, stringLiteral(text(resource), resource));
  }
  return Object.freeze(Object.fromEntries(entries));
}

export function compileExpression(request: {
  readonly source: string;
  readonly language: string | undefined;
  readonly fields: Readonly<Record<string, ValueKind>>;
  readonly expectedKind?: ValueKind;
}): CompiledExpression {
  const { source, fields } = request;
  const root = parseExpression(source, request.language);
  const text = (node: SyntaxNode) => source.slice(node.from, node.to);
  const referencedFields = new Set<string>();

  function compile(node: SyntaxNode, depth: number): Evaluator {
    if (depth > MAX_DEPTH) {
      throw new ExpressionError(
        "expression_limit",
        "Syntax tree exceeds the supported depth",
        node,
      );
    }
    const rec = (child: SyntaxNode) => compile(child, depth + 1);
    const children = childrenOf(node);
    const [first, second, third] = children;
    switch (node.name) {
      case "Expression":
        if (children.length === 1 && first) return rec(first);
        break;
      case "ParenthesizedExpression":
        if (children.length === 3 && second) return rec(second);
        break;
      case "NumericLiteral": {
        const token = text(node);
        return constant(
          decodeProcessValue(token.includes(".") ? "decimal" : "long", token),
        );
      }
      case "BooleanLiteral":
        return constant(boolean(text(node) === "true"));
      case "StringLiteral":
        return constant({
          kind: "string",
          value: stringLiteral(text(node), node),
        });
      case "VariableName": {
        const name = text(node);
        const kind = Object.hasOwn(fields, name) ? fields[name] : undefined;
        if (kind === undefined)
          throw new ExpressionError(
            "unknown_field",
            `Undeclared field: ${name}`,
            node,
          );
        referencedFields.add(name);
        return {
          kind,
          evaluate(data) {
            const value = Object.hasOwn(data, name) ? data[name] : undefined;
            if (value === undefined)
              throw new ExpressionError(
                "missing_value",
                `Field has no value: ${name}`,
                node,
              );
            if (value.kind !== kind)
              throw new ExpressionError(
                "wrong_type",
                `Field has the wrong type: ${name}`,
                node,
              );
            return value;
          },
        };
      }
      case "Conjunction":
      case "Disjunction": {
        if (children.length !== 3 || !first || !third) break;
        const a = rec(first);
        const b = rec(third);
        if (a.kind !== "boolean" || b.kind !== "boolean") {
          throw new ExpressionError(
            "wrong_type",
            "Boolean operators require boolean operands",
            node,
          );
        }
        const conjunction = node.name === "Conjunction";
        return {
          kind: "boolean",
          evaluate(data) {
            const left = bool(a.evaluate(data));
            return boolean(
              conjunction
                ? left && bool(b.evaluate(data))
                : left || bool(b.evaluate(data)),
            );
          },
        };
      }
      case "Comparison": {
        if (children.length !== 3 || !first || !second || !third) break;
        const a = rec(first);
        const b = rec(third);
        const op = text(second);
        if (!["=", "!=", ">", ">=", "<", "<="].includes(op)) break;
        const numbers = isNumericKind(a.kind) && isNumericKind(b.kind);
        const scalarEquality =
          (a.kind === "string" || a.kind === "boolean") &&
          a.kind === b.kind &&
          (op === "=" || op === "!=");
        if (!numbers && !scalarEquality) {
          throw new ExpressionError(
            "wrong_type",
            "Incompatible comparison operands",
            node,
          );
        }
        return {
          kind: "boolean",
          evaluate(data) {
            const left = a.evaluate(data);
            const right = b.evaluate(data);
            return boolean(
              comparison(
                op,
                numbers
                  ? compareNumbers(numeric(left), numeric(right))
                  : left.value === right.value
                    ? 0
                    : 1,
              ),
            );
          },
        };
      }
      case "ArithmeticExpression": {
        if (!first || !second) break;
        if (children.length === 2) {
          const sign = text(first);
          if (sign !== "+" && sign !== "-") break;
          const operand = rec(second);
          if (!isNumericKind(operand.kind))
            throw new ExpressionError(
              "wrong_type",
              "Expected numeric operand",
              node,
            );
          return sign === "+"
            ? operand
            : {
                kind: operand.kind,
                evaluate: (data) =>
                  calculate(
                    "subtract",
                    longValue(0n),
                    numeric(operand.evaluate(data)),
                  ),
              };
        }
        if (children.length !== 3 || !third) break;
        const symbol = text(second);
        const operation =
          symbol === "+"
            ? "add"
            : symbol === "-"
              ? "subtract"
              : symbol === "*"
                ? "multiply"
                : symbol === "/"
                  ? "divide"
                  : undefined;
        if (operation === undefined) break;
        const left = rec(first);
        const right = rec(third);
        if (!isNumericKind(left.kind) || !isNumericKind(right.kind)) {
          throw new ExpressionError(
            "wrong_type",
            "Arithmetic requires numeric operands",
            node,
          );
        }
        return {
          kind:
            left.kind === "long" && right.kind === "long" ? "long" : "decimal",
          evaluate: (data) =>
            calculate(
              operation,
              numeric(left.evaluate(data)),
              numeric(right.evaluate(data)),
            ),
        };
      }
      case "FunctionInvocation": {
        if (
          children.length !== 4 ||
          !first ||
          first.name !== "VariableName" ||
          third?.name !== "PositionalParameters"
        )
          break;
        const name = text(first);
        const args = childrenOf(third);
        const [firstArg, secondArg, thirdArg] = args;
        if (name === "all" && args.length === 1 && firstArg) {
          const operand = rec(firstArg);
          if (operand.kind !== "boolean-list")
            throw new ExpressionError(
              "wrong_type",
              "all requires a boolean list",
              node,
            );
          return {
            kind: "boolean",
            evaluate(data) {
              const value = operand.evaluate(data);
              if (value.kind !== "boolean-list")
                throw new ExpressionError(
                  "wrong_type",
                  "Expected a boolean list",
                );
              return boolean(value.value.every((item) => item));
            },
          };
        }
        if (name === "not" && args.length === 1 && firstArg) {
          const operand = rec(firstArg);
          if (operand.kind !== "boolean")
            throw new ExpressionError(
              "wrong_type",
              "not requires a boolean",
              node,
            );
          return {
            kind: "boolean",
            evaluate: (data) => boolean(!bool(operand.evaluate(data))),
          };
        }
        if (
          (name !== "round_div_half_up" && name !== "round_div_half_even") ||
          args.length !== 3 ||
          !firstArg ||
          !secondArg ||
          !thirdArg
        )
          break;
        const a = rec(firstArg);
        const b = rec(secondArg);
        const scale = rec(thirdArg);
        if (
          !isNumericKind(a.kind) ||
          !isNumericKind(b.kind) ||
          scale.kind !== "long"
        ) {
          throw new ExpressionError(
            "wrong_type",
            "Rounded division requires two numbers and a long scale",
            node,
          );
        }
        const mode = name === "round_div_half_up" ? "HALF_UP" : "HALF_EVEN";
        return {
          kind: "decimal",
          evaluate(data) {
            const left = numeric(a.evaluate(data));
            const right = numeric(b.evaluate(data));
            const places = scale.evaluate(data);
            if (
              places.kind !== "long" ||
              places.value < 0n ||
              places.value > BigInt(DECIMAL_SCALE)
            ) {
              throw new ExpressionError(
                "expression_limit",
                "Rounding scale outside the supported range",
                node,
              );
            }
            return divideRounded(left, right, Number(places.value), mode);
          },
        };
      }
    }
    throw new ExpressionError(
      "unsupported_syntax",
      `Unsupported expression construct: ${node.name}`,
      node,
    );
  }

  const result = compile(root, 0);
  if (
    request.expectedKind !== undefined &&
    result.kind !== request.expectedKind
  ) {
    throw new ExpressionError(
      "wrong_type",
      `Expected expression of type ${request.expectedKind}, got ${result.kind}`,
    );
  }
  return { ...result, referencedFields: Object.freeze([...referencedFields]) };
}

export type { DecimalInterval, DecisionRule } from "./decision-cells.js";
export {
  DecisionCoverageError,
  matchesInterval,
  validateDecisionCoverage,
} from "./decision-cells.js";

export function readDecisionInterval(source: string): DecimalInterval {
  const root = parseExpression(source, EXPRESSION_LANGUAGE);
  const test = root.firstChild;
  const interval = test?.firstChild;
  if (
    test?.name === "SimplePositiveUnaryTest" &&
    interval?.name === "Interval"
  ) {
    const [open, lower, , upper, close] = childrenOf(interval);
    if (
      open &&
      lower?.name === "NumericLiteral" &&
      upper?.name === "NumericLiteral" &&
      close
    )
      return {
        lower: decimalBoundary(source, lower, open.name === "["),
        upper: decimalBoundary(source, upper, close.name === "]"),
      };
  }
  if (
    test?.name === "SimplePositiveUnaryTest" &&
    interval?.name === "CompareOp"
  ) {
    const number = interval.nextSibling;
    const operator = source.slice(interval.from, interval.to);
    if (number?.name === "NumericLiteral") {
      if (operator === "<" || operator === "<=")
        return { upper: decimalBoundary(source, number, operator === "<=") };
      if (operator === ">" || operator === ">=")
        return { lower: decimalBoundary(source, number, operator === ">=") };
    }
  }
  throw new ExpressionError(
    "unsupported_syntax",
    "Expected an interval with fixed decimal bounds",
    root,
  );
}

export function readDecisionOutput(source: string): readonly string[] {
  const root = parseExpression(source, EXPRESSION_LANGUAGE);
  const list = root.firstChild;
  if (list?.name === "List") {
    const entries = childrenOf(list).slice(1, -1);
    if (entries.every((entry) => entry.name === "StringLiteral"))
      return decodeProcessValue(
        "string-list",
        entries.map((entry) =>
          stringLiteral(source.slice(entry.from, entry.to), entry),
        ),
      ).value;
  }
  throw new ExpressionError(
    "unsupported_syntax",
    "Expected a literal list of strings",
    root,
  );
}
