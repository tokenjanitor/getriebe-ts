import {
  type Persistence,
  PersistenceError,
  type StorageTransaction,
} from "@getriebe/persistence";
import { type Cause, Context, Data, Effect, Exit } from "effect";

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

export function storageOperation<A>(
  run: () => Promise<A>,
): Effect.Effect<A, StorageFailure>;
export function storageOperation<A, E>(
  run: () => Promise<A>,
  expected: (cause: unknown) => E | undefined,
): Effect.Effect<A, StorageFailure | E>;
export function storageOperation<A, E>(
  run: () => Promise<A>,
  expected?: (cause: unknown) => E | undefined,
): Effect.Effect<A, StorageFailure | E> {
  return Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(
    Effect.catch((cause): Effect.Effect<never, StorageFailure | E> => {
      if (cause instanceof PersistenceError)
        return Effect.fail(storageFailure(cause));
      const error = expected?.(cause);
      return error === undefined ? Effect.die(cause) : Effect.fail(error);
    }),
  );
}

export interface TransactionService {
  run<A, E, R>(
    work: (tx: StorageTransaction) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | StorageFailure, R>;
}

export const Transactions = Context.Service<TransactionService>(
  "getriebe/server-effect/Transactions",
);

export function makeTransactions(persistence: Persistence): TransactionService {
  return {
    run<A, E, R>(work: (tx: StorageTransaction) => Effect.Effect<A, E, R>) {
      return Effect.contextWith((context: Context.Context<R>) =>
        Effect.suspend(() => {
          class Rollback extends Error {
            readonly failure: Cause.Cause<E>;

            constructor(failure: Cause.Cause<E>) {
              super("Effect transaction rolled back");
              this.failure = failure;
            }
          }
          const run = Effect.runPromiseExitWith(context);

          // The Promise adapter commits only on callback success. Cross that
          // seam with a rejection, then restore the original typed Cause.
          return Effect.tryPromise({
            try: () =>
              persistence.transaction(async (tx) => {
                const exit = await run(Effect.suspend(() => work(tx)));
                if (Exit.isFailure(exit)) throw new Rollback(exit.cause);
                return exit.value;
              }),
            catch: (cause) => cause,
          }).pipe(
            Effect.catch((cause): Effect.Effect<never, StorageFailure | E> => {
              if (cause instanceof Rollback)
                return Effect.failCause(cause.failure);
              return cause instanceof PersistenceError
                ? Effect.fail(storageFailure(cause))
                : Effect.die(cause);
            }),
          );
        }),
      ).pipe(Effect.uninterruptible);
    },
  };
}
