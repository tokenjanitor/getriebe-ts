import type { ProcessValue } from "@getriebe/process-values";
import type { ParallelMultiInstance } from "./definition.js";

export interface MultiInstanceRound {
  readonly items: readonly string[];
  readonly votes: readonly (boolean | null)[];
}

export function validateRoundItems(
  plan: ParallelMultiInstance,
  value: ProcessValue | undefined,
): string | undefined {
  if (value?.kind !== "string-list" || value.value.length === 0)
    return `Expected a nonempty string list in ${plan.inputField}`;
  const seen = new Set<string>();
  for (const item of value.value) {
    if (!Object.hasOwn(plan.roleByItem, item))
      return `Unknown item in ${plan.inputField}: ${JSON.stringify(item)}`;
    if (seen.has(item))
      return `Duplicate item in ${plan.inputField}: ${JSON.stringify(item)}`;
    seen.add(item);
  }
  return;
}

export function restoreRound(
  plan: ParallelMultiInstance,
  value: unknown,
): MultiInstanceRound {
  if (
    value === null ||
    typeof value !== "object" ||
    !("items" in value) ||
    !("votes" in value) ||
    !Array.isArray(value.items) ||
    !Array.isArray(value.votes)
  )
    throw new TypeError("Invalid Multi-Instance round snapshot");
  const items: readonly unknown[] = value.items;
  const votes: readonly unknown[] = value.votes;
  if (
    !items.every((item) => typeof item === "string") ||
    validateRoundItems(plan, { kind: "string-list", value: items }) !==
      undefined ||
    !votes.every((vote) => vote === null || typeof vote === "boolean") ||
    items.length !== votes.length ||
    !votes.includes(null)
  )
    throw new TypeError("Invalid items or results in a Multi-Instance round");
  return { items, votes };
}
