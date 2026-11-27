import type { StorageTransaction } from "@getriebe/persistence";
import { Effect } from "effect";
import { getAccount } from "../auth/accounts.ts";
import { storageOperation } from "../persistence/transactions.ts";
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

export const resolveRecipient = Effect.fn("Worklist.resolveRecipient")(
  function* (tx: StorageTransaction, value: unknown, bpmnElementId?: string) {
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value !== value.trim()
    )
      return yield* Effect.fail(new RecipientResolutionError(bpmnElementId));
    const account = yield* storageOperation(() => getAccount(tx, value));
    if (account === undefined)
      return yield* Effect.fail(new RecipientResolutionError(bpmnElementId));
    return actorSnapshot(account);
  },
);
