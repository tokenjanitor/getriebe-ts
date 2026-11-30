import {
  decodeProcessData,
  type EncodedProcessValue,
  encodeProcessValue,
  type ProcessValue,
  type ValueKind,
} from "@getriebe/process-values";
import type { MultiInstance } from "./definition.js";

export interface MultiInstanceRound {
  readonly items: readonly string[];
  readonly votes: readonly (boolean | null)[];
  readonly sharedInputs?: Readonly<Record<string, EncodedProcessValue>>;
}

export function roundRole(
  plan: MultiInstance,
  item: string,
): string | undefined {
  if (plan.roleByItem === undefined) return plan.resourceId;
  return Object.hasOwn(plan.roleByItem, item)
    ? plan.roleByItem[item]
    : undefined;
}

export function validateRoundItems(
  plan: MultiInstance,
  value: ProcessValue | undefined,
): string | undefined {
  if (value?.kind !== "string-list" || value.value.length === 0)
    return `Expected a nonempty string list in ${plan.inputField}`;
  const seen = new Set<string>();
  for (const item of value.value) {
    if (typeof item !== "string")
      return `Expected a string item in ${plan.inputField}`;
    if (roundRole(plan, item) === undefined)
      return `Unknown item in ${plan.inputField}: ${JSON.stringify(item)}`;
    if (seen.has(item))
      return `Duplicate item in ${plan.inputField}: ${JSON.stringify(item)}`;
    seen.add(item);
  }
  return;
}

export function restoreRound(
  plan: MultiInstance,
  value: unknown,
  roundInputFields?: Readonly<Record<string, ValueKind>>,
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
  if (!plan.sequential) return { items, votes };
  if (
    roundInputFields === undefined ||
    !("sharedInputs" in value) ||
    votes.slice(votes.indexOf(null)).some((vote) => vote !== null)
  )
    throw new TypeError("Invalid sequential Multi-Instance round");
  const data = decodeProcessData(roundInputFields, value.sharedInputs);
  const sharedInputs = Object.entries(roundInputFields).map(([field]) => {
    const input = data[field];
    if (input === undefined)
      throw new TypeError("Missing shared input in sequential round");
    return [field, encodeProcessValue(input)] as const;
  });
  return { items, votes, sharedInputs: Object.fromEntries(sharedInputs) };
}
