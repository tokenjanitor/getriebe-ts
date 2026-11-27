import { AsyncLocalStorage } from "node:async_hooks";
import {
  type JsonValue,
  type Persistence,
  PersistenceError,
  type StorageCapabilities,
  type StorageTransaction,
} from "./contract.ts";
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

  function queryKey(namespace: string, id: string): readonly string[] {
    checkKey(namespace);
    checkKey(id);
    return [namespace, id];
  }

  const transaction: StorageTransaction = {
    get: (namespace, id) =>
      run(async () => {
        const { rows } = await query(
          "SELECT value FROM getriebe_record WHERE namespace = $1 AND id = $2",
          queryKey(namespace, id),
        );
        const row = rows[0];
        return row === undefined ? undefined : decode(row.value);
      }),
    list: (namespace) =>
      run(async () => {
        checkKey(namespace);
        const { rows } = await query(
          "SELECT id, value FROM getriebe_record WHERE namespace = $1",
          [namespace],
        );
        return rows
          .map((row) => {
            if (typeof row.id !== "string") {
              throw new PersistenceError("storage", "Invalid stored record ID");
            }
            return { id: row.id, value: decode(row.value) };
          })
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }),
    put: (namespace, id, value) =>
      run(async () => {
        await query(
          `INSERT INTO getriebe_record (namespace, id, value) VALUES ($1, $2, $3)
           ON CONFLICT (namespace, id) DO UPDATE SET value = excluded.value`,
          [...queryKey(namespace, id), encode(value)],
        );
      }),
    delete: (namespace, id) =>
      run(async () => {
        const { changes } = await query(
          "DELETE FROM getriebe_record WHERE namespace = $1 AND id = $2",
          queryKey(namespace, id),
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

function checkKey(value: string): void {
  if (
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > 512 ||
    value.includes("\0") ||
    !value.isWellFormed()
  ) {
    throw new PersistenceError(
      "invalid-use",
      "Storage namespaces and IDs must be nonempty Unicode strings of at most 512 UTF-8 bytes and cannot contain NUL",
    );
  }
}

function encode(value: JsonValue): string {
  try {
    const encoded = JSON.stringify(value, (_key, child: unknown) => {
      if (typeof child === "number" && !Number.isFinite(child)) {
        throw new TypeError("Non-finite numbers are not JSON values");
      }
      if (
        child === undefined ||
        typeof child === "function" ||
        typeof child === "symbol"
      ) {
        throw new TypeError("Unsupported JSON value");
      }
      return child;
    });
    return encoded;
  } catch (cause) {
    throw new PersistenceError(
      "invalid-use",
      "Record cannot be represented as JSON",
      { cause },
    );
  }
}

function decode(value: unknown): JsonValue {
  if (typeof value !== "string") {
    throw new PersistenceError(
      "storage",
      "Stored record value is not JSON text",
    );
  }
  try {
    return JSON.parse(value) as JsonValue;
  } catch (cause) {
    throw new PersistenceError(
      "storage",
      "Stored record contains invalid JSON",
      { cause },
    );
  }
}
