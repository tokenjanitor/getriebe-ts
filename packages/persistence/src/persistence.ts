import { AsyncLocalStorage } from "node:async_hooks";
import {
  type Persistence,
  PersistenceError,
  type StorageCapabilities,
  type StorageTransaction,
} from "./contract.ts";
import {
  checkRecordKey,
  decodeRecordValue,
  decodeStoredRecords,
  encodeRecordValue,
  recordKey,
  recordStoreSql,
} from "./record-format.ts";
import type { Query } from "./schema.ts";

type BeginTransaction = <T>(work: (query: Query) => Promise<T>) => Promise<T>;

export function createPersistence(
  capabilities: StorageCapabilities,
  begin: BeginTransaction,
  dispose: () => Promise<void>,
): Persistence {
  const scope = new AsyncLocalStorage<{ active: boolean }>();
  const running = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;

  const nested = () => scope.getStore()?.active === true;

  return {
    capabilities: Object.freeze(capabilities),
    async transaction(work) {
      if (closing !== undefined || nested()) {
        throw new PersistenceError(
          "invalid-use",
          "Storage is closing or already has an active transaction in this callback",
        );
      }

      const operation = begin(async (query) => {
        const state = { active: true };
        try {
          return await scope.run(state, () => withRecords(query, work));
        } finally {
          state.active = false;
        }
      });
      running.add(operation);
      try {
        return await operation;
      } finally {
        running.delete(operation);
      }
    },
    async close() {
      if (nested()) {
        throw new PersistenceError(
          "invalid-use",
          "Storage cannot be closed from its own transaction callback",
        );
      }
      closing ??= Promise.allSettled(running).then(dispose);
      await closing;
    },
  };
}

async function withRecords<T>(
  query: Query,
  work: (transaction: StorageTransaction) => Promise<T> | T,
): Promise<T> {
  let active = true;
  let failure: unknown;
  let failed = false;
  const pending = new Set<Promise<unknown>>();

  function run<R>(operation: () => Promise<R>): Promise<R> {
    if (!active) {
      return Promise.reject(
        new PersistenceError(
          "invalid-use",
          "The storage transaction has ended",
        ),
      );
    }

    const result = operation();
    pending.add(result);
    void result.then(
      () => pending.delete(result),
      (error: unknown) => {
        if (!failed) {
          failure = error;
          failed = true;
        }
        pending.delete(result);
      },
    );
    return result;
  }

  const transaction: StorageTransaction = {
    get: (namespace, id) =>
      run(async () => {
        const { rows } = await query(
          recordStoreSql.get,
          recordKey(namespace, id),
        );
        const row = rows[0];
        return row === undefined ? undefined : decodeRecordValue(row.value);
      }),
    list: (namespace) =>
      run(async () => {
        checkRecordKey(namespace);
        const { rows } = await query(recordStoreSql.list, [namespace]);
        return decodeStoredRecords(rows);
      }),
    put: (namespace, id, value) =>
      run(async () => {
        await query(recordStoreSql.put, [
          ...recordKey(namespace, id),
          encodeRecordValue(value),
        ]);
      }),
    delete: (namespace, id) =>
      run(async () => {
        const { changes } = await query(
          recordStoreSql.delete,
          recordKey(namespace, id),
        );
        return changes > 0;
      }),
  };

  try {
    const value = await work(transaction);
    if (pending.size > 0) {
      throw new PersistenceError(
        "invalid-use",
        "Await storage operations before leaving the transaction callback",
      );
    }
    if (failed) {
      throw failure;
    }
    return value;
  } finally {
    active = false;
    await Promise.allSettled(pending);
  }
}
