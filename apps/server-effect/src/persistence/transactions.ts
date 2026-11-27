import {
  type JsonValue,
  PersistenceError,
  type StoredRecord,
} from "@getriebe/persistence";
import { Context, Data, Deferred, Effect, Exit, Semaphore } from "effect";

export class StorageConflict extends Data.TaggedError("StorageConflict")<{
  readonly cause: PersistenceError;
}> {}

export class CommitUnknown extends Data.TaggedError("CommitUnknown")<{
  readonly cause: PersistenceError;
}> {}

export class StorageUnavailable extends Data.TaggedError("StorageUnavailable")<{
  readonly cause: PersistenceError;
}> {}

export class StorageFault extends Data.TaggedError("StorageFault")<{
  readonly cause: PersistenceError;
}> {}

export type StorageFailure =
  | StorageConflict
  | CommitUnknown
  | StorageUnavailable
  | StorageFault;

export function storageFailure(cause: PersistenceError): StorageFailure {
  switch (cause.code) {
    case "conflict":
      return new StorageConflict({ cause });
    case "commit-unknown":
      return new CommitUnknown({ cause });
    case "unavailable":
      return new StorageUnavailable({ cause });
    default:
      return new StorageFault({ cause });
  }
}

export interface StorageTransaction {
  get(
    namespace: string,
    id: string,
  ): Effect.Effect<JsonValue | undefined, StorageFailure>;
  list(
    namespace: string,
  ): Effect.Effect<readonly StoredRecord[], StorageFailure>;
  put(
    namespace: string,
    id: string,
    value: JsonValue,
  ): Effect.Effect<void, StorageFailure>;
  delete(namespace: string, id: string): Effect.Effect<boolean, StorageFailure>;
}

export interface TransactionService {
  run<A, E, R>(
    work: (tx: StorageTransaction) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | StorageFailure, R>;
}

export const Transactions = Context.Service<TransactionService>(
  "getriebe/server-effect/Transactions",
);

export interface QueryResult {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly changes: number;
}

export type Query = (
  sql: string,
  parameters?: readonly string[],
) => Effect.Effect<QueryResult, StorageFailure>;

type RunSqlTransaction = <A, E, R>(
  work: (query: Query) => Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | StorageFailure, R>;

interface Participation {
  readonly owner: symbol;
  active: boolean;
}

const Participation = Context.Reference<readonly Participation[]>(
  "getriebe/server-effect/ActiveTransactions",
  { defaultValue: () => [] },
);

function invalidUse(message: string): StorageFault {
  return new StorageFault({
    cause: new PersistenceError("invalid-use", message),
  });
}

export const makeTransactionService = Effect.fn("Storage.scopedTransactions")(
  function* (transact: RunSqlTransaction) {
    const owner = Symbol("database");
    const drained = yield* Deferred.make<void>();
    let closing = false;
    let inFlight = 0;

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        closing = true;
        return inFlight === 0 ? Effect.void : Deferred.await(drained);
      }),
    );

    return {
      run<A, E, R>(work: (tx: StorageTransaction) => Effect.Effect<A, E, R>) {
        return Effect.uninterruptible(
          Effect.gen(function* () {
            const parents = yield* Participation;
            if (
              closing ||
              parents.some((parent) => parent.active && parent.owner === owner)
            )
              return yield* invalidUse(
                "Storage is closing or already has an active transaction in this callback",
              );

            inFlight++;
            const participation: Participation = { owner, active: true };
            return yield* Effect.suspend(() =>
              transact((query) => withRecords(query, work)),
            ).pipe(
              Effect.provideService(Participation, [...parents, participation]),
              Effect.ensuring(
                Effect.suspend(() => {
                  participation.active = false;
                  inFlight--;
                  return closing && inFlight === 0
                    ? Effect.asVoid(Deferred.succeed(drained, undefined))
                    : Effect.void;
                }),
              ),
            );
          }),
        );
      },
    } satisfies TransactionService;
  },
);

function withRecords<A, E, R>(
  query: Query,
  work: (tx: StorageTransaction) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const queries = yield* Semaphore.make(1);
    let active = true;
    let inFlight = 0;
    let failure: StorageFailure | undefined;

    function run<T>(operation: Effect.Effect<T, StorageFailure>) {
      return Effect.uninterruptible(
        Effect.suspend(() => {
          if (!active)
            return Effect.fail(invalidUse("The storage transaction has ended"));
          inFlight++;
          return queries
            .withPermit(
              Effect.suspend(() =>
                active
                  ? operation.pipe(
                      Effect.tapError((error) =>
                        Effect.sync(() => {
                          failure ??= error;
                        }),
                      ),
                    )
                  : Effect.fail(
                      invalidUse("The storage transaction has ended"),
                    ),
              ),
            )
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  inFlight--;
                }),
              ),
            );
        }),
      );
    }

    const transaction: StorageTransaction = {
      get: (namespace, id) =>
        run(
          Effect.gen(function* () {
            yield* checkKey(namespace);
            yield* checkKey(id);
            const { rows } = yield* query(
              "SELECT value FROM getriebe_record WHERE namespace = $1 AND id = $2",
              [namespace, id],
            );
            return rows[0] === undefined
              ? undefined
              : yield* decode(rows[0].value);
          }),
        ),
      list: (namespace) =>
        run(
          Effect.gen(function* () {
            yield* checkKey(namespace);
            const { rows } = yield* query(
              "SELECT id, value FROM getriebe_record WHERE namespace = $1",
              [namespace],
            );
            const records: StoredRecord[] = [];
            for (const row of rows) {
              if (typeof row.id !== "string")
                return yield* new StorageFault({
                  cause: new PersistenceError(
                    "storage",
                    "Invalid stored record ID",
                  ),
                });
              records.push({ id: row.id, value: yield* decode(row.value) });
            }
            return records.sort((a, b) =>
              a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
            );
          }),
        ),
      put: (namespace, id, value) =>
        run(
          Effect.gen(function* () {
            yield* checkKey(namespace);
            yield* checkKey(id);
            const encoded = yield* encode(value);
            yield* query(
              `INSERT INTO getriebe_record (namespace, id, value) VALUES ($1, $2, $3)
           ON CONFLICT (namespace, id) DO UPDATE SET value = excluded.value`,
              [namespace, id, encoded],
            );
          }),
        ),
      delete: (namespace, id) =>
        run(
          Effect.gen(function* () {
            yield* checkKey(namespace);
            yield* checkKey(id);
            const { changes } = yield* query(
              "DELETE FROM getriebe_record WHERE namespace = $1 AND id = $2",
              [namespace, id],
            );
            return changes > 0;
          }),
        ),
    };

    const result = yield* Effect.exit(Effect.suspend(() => work(transaction)));
    const pending = inFlight > 0;
    active = false;
    // Wait for any driver operation already started before committing or rolling back.
    if (pending) yield* queries.withPermit(Effect.void);
    if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
    if (pending)
      return yield* invalidUse(
        "Await storage operations before leaving the transaction callback",
      );
    if (failure !== undefined) return yield* failure;
    return result.value;
  });
}

function checkKey(value: string) {
  if (
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > 512 ||
    value.includes("\0") ||
    !value.isWellFormed()
  )
    return Effect.fail(
      invalidUse(
        "Storage namespaces and IDs must be nonempty Unicode strings of at most 512 UTF-8 bytes and cannot contain NUL",
      ),
    );
  return Effect.void;
}

function encode(value: JsonValue) {
  return Effect.try({
    try: () =>
      JSON.stringify(value, (_key, child: unknown) => {
        if (typeof child === "number" && !Number.isFinite(child))
          throw new TypeError("Non-finite numbers are not JSON values");
        if (
          child === undefined ||
          typeof child === "function" ||
          typeof child === "symbol"
        )
          throw new TypeError("Unsupported JSON value");
        return child;
      }),
    catch: (cause) =>
      new StorageFault({
        cause: new PersistenceError(
          "invalid-use",
          "Record cannot be represented as JSON",
          { cause },
        ),
      }),
  });
}

function decode(value: unknown) {
  if (typeof value !== "string")
    return Effect.fail(
      new StorageFault({
        cause: new PersistenceError(
          "storage",
          "Stored record value is not JSON text",
        ),
      }),
    );
  return Effect.try({
    try: () => JSON.parse(value) as JsonValue,
    catch: (cause) =>
      new StorageFault({
        cause: new PersistenceError(
          "storage",
          "Stored record contains invalid JSON",
          { cause },
        ),
      }),
  });
}
