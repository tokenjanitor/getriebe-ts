import {
  checkRecordKey,
  decodeRecordValue,
  decodeStoredRecords,
  encodeRecordValue,
  type JsonValue,
  PersistenceError,
  recordKey,
  recordStoreSql,
  type StoredRecord,
} from "@getriebe/persistence";
import { Context, Data, Deferred, Effect, Exit, Semaphore } from "effect";
import { type TimerTable, timerTable } from "./timers.ts";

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
  readonly timers?: TimerTable;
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
  "getriebe/server/Transactions",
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
  "getriebe/server/ActiveTransactions",
  { defaultValue: () => [] },
);

function invalidUse(message: string): StorageFault {
  return new StorageFault({
    cause: new PersistenceError("invalid-use", message),
  });
}

export const makeTransactionService = Effect.fn("Storage.scopedTransactions")(
  function* (transact: RunSqlTransaction, supportsTimers: boolean) {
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
              transact((query) => withRecords(query, work, supportsTimers)),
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
  supportsTimers: boolean,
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

    const timedQuery: Query = (sql, parameters) => run(query(sql, parameters));
    const transaction: StorageTransaction = {
      ...(supportsTimers ? { timers: timerTable(timedQuery) } : {}),
      get: (namespace, id) =>
        run(
          Effect.gen(function* () {
            const key = yield* storageFormatEffect(() =>
              recordKey(namespace, id),
            );
            const { rows } = yield* query(recordStoreSql.get, key);
            const row = rows[0];
            return row === undefined
              ? undefined
              : yield* storageFormatEffect(() => decodeRecordValue(row.value));
          }),
        ),
      list: (namespace) =>
        run(
          Effect.gen(function* () {
            yield* storageFormatEffect(() => checkRecordKey(namespace));
            const { rows } = yield* query(recordStoreSql.list, [namespace]);
            return yield* storageFormatEffect(() => decodeStoredRecords(rows));
          }),
        ),
      put: (namespace, id, value) =>
        run(
          Effect.gen(function* () {
            const parameters = yield* storageFormatEffect(() => [
              ...recordKey(namespace, id),
              encodeRecordValue(value),
            ]);
            yield* query(recordStoreSql.put, parameters);
          }),
        ),
      delete: (namespace, id) =>
        run(
          Effect.gen(function* () {
            const key = yield* storageFormatEffect(() =>
              recordKey(namespace, id),
            );
            const { changes } = yield* query(recordStoreSql.delete, key);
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

export function storageFormatEffect<A>(
  run: () => A,
): Effect.Effect<A, StorageFailure> {
  return Effect.try({
    try: run,
    catch: (cause) => {
      if (cause instanceof PersistenceError) return storageFailure(cause);
      throw cause;
    },
  });
}
