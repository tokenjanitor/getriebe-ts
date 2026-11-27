import type { StorageTransaction } from "@getriebe/persistence";
import type { Person } from "@getriebe/resource";
import { getAccount } from "../auth/accounts.ts";
import { actorSnapshot } from "./repository.ts";

export class RecipientResolutionError extends Error {
  readonly code = "invalid-task-recipient";
  readonly bpmnElementId: string | undefined;

  constructor(bpmnElementId?: string) {
    super("The task recipient does not identify an existing account");
    this.name = "RecipientResolutionError";
    this.bpmnElementId = bpmnElementId;
  }
}

export async function resolveRecipient(
  tx: StorageTransaction,
  value: unknown,
  bpmnElementId?: string,
): Promise<Person> {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value !== value.trim()
  )
    throw new RecipientResolutionError(bpmnElementId);
  const account = await getAccount(tx, value);
  if (account === undefined) throw new RecipientResolutionError(bpmnElementId);
  return actorSnapshot(account);
}
