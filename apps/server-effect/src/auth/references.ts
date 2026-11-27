import { Effect } from "effect";
import type { StorageTransaction } from "../persistence/transactions.ts";

export const retainUserReference = Effect.fn("References.retainUserReference")(
  function* (tx: StorageTransaction, userId: string) {
    yield* tx.put("history-user-refs", userId, true);
  },
);

export const retainRoleReference = Effect.fn("References.retainRoleReference")(
  function* (tx: StorageTransaction, roleKey: string) {
    yield* tx.put("history-role-refs", roleKey, true);
  },
);

export const userReferenced = Effect.fn("References.userReferenced")(function* (
  tx: StorageTransaction,
  id: string,
) {
  return (yield* tx.get("history-user-refs", id)) === true;
});

export const roleReferenced = Effect.fn("References.roleReferenced")(function* (
  tx: StorageTransaction,
  key: string,
) {
  return (yield* tx.get("history-role-refs", key)) === true;
});
