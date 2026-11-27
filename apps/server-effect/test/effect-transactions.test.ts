import assert from "node:assert/strict";
import { openSqlite } from "@getriebe/persistence";
import {
  Cause,
  Context,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
} from "effect";
import { test } from "vitest";
import {
  makeTransactions,
  storageOperation,
} from "../src/persistence/transactions.ts";

const identity = Context.Service<string>("test/transactions/identity");
class Rejected extends Data.TaggedError("Rejected")<{
  readonly user: string;
}> {}

test("a typed failure retains its Context and rolls back work already written", async (t) => {
  const store = await openSqlite({ path: ":memory:" });
  t.onTestFinished(() => store.close());
  const tx = makeTransactions(store);
  const rejected = await Effect.runPromiseExit(
    tx
      .run((records) =>
        Effect.gen(function* () {
          const user = yield* identity;
          yield* storageOperation(() => records.put("test", "audit", user));
          return yield* new Rejected({ user });
        }),
      )
      .pipe(Effect.provideService(identity, "reviewer")),
  );

  assert.deepEqual(
    Exit.findErrorOption(rejected),
    Option.some(new Rejected({ user: "reviewer" })),
  );
  assert.equal(
    await store.transaction((records) => records.get("test", "audit")),
    undefined,
  );
});

test("a defect rolls back and stays outside the expected failure channel", async (t) => {
  const store = await openSqlite({ path: ":memory:" });
  t.onTestFinished(() => store.close());
  const invariant = new TypeError("fixture invariant");
  const exit = await Effect.runPromiseExit(
    makeTransactions(store).run((records) =>
      Effect.gen(function* () {
        yield* storageOperation(() => records.put("test", "audit", true));
        return yield* Effect.die(invariant);
      }),
    ),
  );
  assert.deepEqual(Exit.findErrorOption(exit), Option.none());
  assert.deepEqual(Exit.findDefect(exit), Result.succeed(invariant));
  assert.equal(
    await store.transaction((records) => records.get("test", "audit")),
    undefined,
  );
});

test("interrupting the caller waits for an admitted transaction to settle", async (t) => {
  const store = await openSqlite({ path: ":memory:" });
  t.onTestFinished(() => store.close());
  const transaction = makeTransactions(store);
  const admitted = Deferred.makeUnsafe<void>();
  const finish = Deferred.makeUnsafe<void>();
  const runner = Effect.runFork(
    transaction.run((records) =>
      Effect.gen(function* () {
        yield* storageOperation(() => records.put("test", "accepted", true));
        yield* Deferred.succeed(admitted, undefined);
        yield* Deferred.await(finish);
      }),
    ),
  );

  try {
    await Effect.runPromise(Deferred.await(admitted));
    runner.interruptUnsafe();
    assert.equal(runner.pollUnsafe(), undefined);
  } finally {
    await Effect.runPromise(Deferred.succeed(finish, undefined));
  }
  const result = await Effect.runPromise(Fiber.await(runner));
  assert.ok(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
  assert.equal(
    await store.transaction((records) => records.get("test", "accepted")),
    true,
  );
});
