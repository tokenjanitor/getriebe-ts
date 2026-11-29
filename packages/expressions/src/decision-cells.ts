import {
  compareNumbers,
  type DecimalValue,
  decodeProcessValue,
} from "@getriebe/process-values";
import type { SyntaxNode } from "@lezer/common";

export interface DecimalBoundary {
  readonly value: DecimalValue;
  readonly inclusive: boolean;
}

export interface DecimalInterval {
  readonly lower?: DecimalBoundary;
  readonly upper?: DecimalBoundary;
}

export interface DecisionRule extends DecimalInterval {
  readonly id: string;
  readonly output: readonly string[];
}

export class DecisionCoverageError extends Error {
  readonly ruleId: string;

  constructor(ruleId: string, message: string) {
    super(message);
    this.name = "DecisionCoverageError";
    this.ruleId = ruleId;
  }
}

export function decimalBoundary(
  source: string,
  node: SyntaxNode,
  inclusive: boolean,
): DecimalBoundary {
  return {
    value: decodeProcessValue("decimal", source.slice(node.from, node.to)),
    inclusive,
  };
}

export function validateDecisionCoverage(rules: readonly DecisionRule[]): void {
  const ordered = [...rules].sort((a, b) => {
    if (a.lower === undefined) return b.lower === undefined ? 0 : -1;
    if (b.lower === undefined) return 1;
    return (
      compareNumbers(a.lower.value, b.lower.value) ||
      Number(b.lower.inclusive) - Number(a.lower.inclusive)
    );
  });

  let previous: DecisionRule | undefined;
  for (const rule of ordered) {
    if (rule.lower && rule.upper) {
      const order = compareNumbers(rule.lower.value, rule.upper.value);
      if (
        order > 0 ||
        (order === 0 && !(rule.lower.inclusive && rule.upper.inclusive))
      )
        throw new DecisionCoverageError(rule.id, "Interval is empty");
    }
    if (previous === undefined) {
      if (rule.lower !== undefined)
        throw new DecisionCoverageError(
          rule.id,
          "Coverage has a gap before this rule",
        );
    } else {
      const { upper } = previous;
      const { lower } = rule;
      if (upper === undefined || lower === undefined)
        throw new DecisionCoverageError(
          rule.id,
          `Interval overlaps rule ${previous.id}`,
        );
      const order = compareNumbers(upper.value, lower.value);
      if (order > 0 || (order === 0 && upper.inclusive && lower.inclusive))
        throw new DecisionCoverageError(
          rule.id,
          `Interval overlaps rule ${previous.id}`,
        );
      if (order < 0 || (order === 0 && !upper.inclusive && !lower.inclusive))
        throw new DecisionCoverageError(
          rule.id,
          `Coverage has a gap after rule ${previous.id}`,
        );
    }
    previous = rule;
  }
  if (previous?.upper !== undefined)
    throw new DecisionCoverageError(
      previous.id,
      "Coverage has a gap after this rule",
    );
}

export function matchesInterval(
  input: DecimalValue,
  interval: DecimalInterval,
): boolean {
  const { lower, upper } = interval;
  if (lower !== undefined) {
    const order = compareNumbers(input, lower.value);
    if (order < 0 || (order === 0 && !lower.inclusive)) return false;
  }
  if (upper !== undefined) {
    const order = compareNumbers(input, upper.value);
    if (order > 0 || (order === 0 && !upper.inclusive)) return false;
  }
  return true;
}
