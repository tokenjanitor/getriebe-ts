import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { test } from "vitest";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { serviceDispatchSuite } from "../../server-test/support/service-dispatch.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { findAccountByUsername } from "../src/auth/accounts.ts";
import { defineEffectServiceHandler } from "../src/index.ts";
import {
  driveInstance,
  initializeInstance,
} from "../src/instances/execution.ts";
import { saveProcessInstance } from "../src/instances/repository.ts";
import { listModels, listModelVersions } from "../src/models/versions.ts";
import type { TransactionService } from "../src/persistence/transactions.ts";
import {
  type ServiceHandler,
  ServiceInvocationError,
} from "../src/services/handlers.ts";
import {
  currentAttempt,
  listServiceExecutions,
} from "../src/services/repository.ts";
import { makeServiceRunner } from "../src/services/runner.ts";
import { createServer, openStorage } from "./fixture.ts";

interface Execution {
  readonly id: string;
  readonly state: string;
  readonly attempts: readonly { readonly id: string; readonly state: string }[];
}
interface Instance {
  readonly serviceTasks: readonly Execution[];
}

async function state(client: HttpClient, process: string, expected: string) {
  const until = Date.now() + 5000;
  let execution: Execution | undefined;
  do {
    execution = (
      await json<Instance>(await client("GET", `/instances/${process}`))
    ).serviceTasks[0];
    if (execution?.state === expected) return execution;
    await delay(20);
  } while (Date.now() < until);
  throw new Error(
    `Expected service state ${expected}, saw ${execution?.state}`,
  );
}

async function parallelModelId(client: HttpClient) {
  const { items } = await json<{
    items: readonly {
      readonly id: string;
      readonly bpmnIdentity: { readonly processId: string };
    }[];
  }>(await client("GET", "/models"));
  const model = items.find(
    ({ bpmnIdentity }) => bpmnIdentity.processId === "parallelReview",
  );
  assert.ok(model);
  return model.id;
}

async function start(client: HttpClient, modelId: string, amount: string) {
  return json<{ id: string }>(
    await client("POST", `/models/${modelId}/instances`, {
      data: { amount },
    }),
    201,
  );
}

durableStorageSuite("Effect scope and service dispatch", (storage) => {
  test("shutdown leaves queued work runnable and an interrupted call requires explicit retry", async (t) => {
    const occupied = Promise.withResolvers<void>();
    const lateReplies: (() => void)[] = [];
    const calls: string[] = [];
    const blockingSignals: AbortSignal[] = [];
    const deliverLateReplies = () => {
      for (const reply of lateReplies.splice(0)) reply();
    };
    const handler = defineEffectServiceHandler(
      { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
      ({ amount }) =>
        Effect.callback((resume, signal) => {
          const reply = () =>
            resume(
              Effect.succeed({ eligible: { kind: "boolean", value: true } }),
            );
          calls.push(amount.value);
          if (calls.length > 4) {
            reply();
            return;
          }
          blockingSignals.push(signal);
          lateReplies.push(reply);
          if (calls.length === 4) occupied.resolve();
        }),
    );
    const options = {
      storage: await storage(t),
      examples: true,
      serviceHandlers: new Map([["check-amount", handler]]),
    };
    const app = await createServer(options);
    t.onTestFinished(async () => {
      deliverLateReplies();
      await app.close();
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const admin = await signIn(origin, "admin");
    const requester = await signIn(origin, "requester");
    const model = await parallelModelId(admin);
    const { id } = await start(admin, model, "40");
    const running = await state(admin, id, "running");
    const runningAttempts = `/service-tasks/${running.id}/attempts`;
    await problem(await requester("POST", runningAttempts), 403, "forbidden");
    await problem(
      await admin("POST", runningAttempts),
      409,
      "attempt-already-running",
    );
    assert.deepEqual(
      (await state(admin, id, "running")).attempts,
      running.attempts,
    );
    const otherInterrupted: string[] = [];
    for (const amount of ["41", "42", "43"]) {
      const next = await start(admin, model, amount);
      await state(admin, next.id, "running");
      otherInterrupted.push(next.id);
    }
    await occupied.promise;
    const pending = await start(admin, model, "44");
    await state(admin, pending.id, "waiting");
    assert.deepEqual(calls, ["40", "41", "42", "43"]);
    assert.ok(blockingSignals.every((signal) => !signal.aborted));
    await app.close();
    assert.equal(blockingSignals.length, 4);
    assert.ok(blockingSignals.every((signal) => signal.aborted));

    const reopened = await createServer(options);
    t.onTestFinished(() => reopened.close());
    const after = await signIn(
      await reopened.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    await state(after, pending.id, "completed");
    const unknown = await state(after, id, "unknown");
    assert.equal(unknown.id, running.id);
    for (const process of otherInterrupted)
      assert.equal((await state(after, process, "unknown")).attempts.length, 1);
    assert.deepEqual(calls, ["40", "41", "42", "43", "44"]);
    deliverLateReplies();
    const old = unknown.attempts[0];
    assert.ok(old);
    const attemptPath = `/service-tasks/${unknown.id}/attempts`;
    const oldAttempt = await json(
      await after("GET", `${attemptPath}/${old.id}`),
    );
    await json(await after("POST", attemptPath), 201);
    const completed = await state(after, id, "completed");
    assert.deepEqual(calls, ["40", "41", "42", "43", "44", "40"]);
    assert.equal(completed.attempts.length, 2);
    assert.deepEqual(
      await json(await after("GET", `${attemptPath}/${old.id}`)),
      oldAttempt,
    );
  });

  test("shutdown drains a result transaction before reconciling interrupted attempts", async (t) => {
    const storageOptions = await storage(t);
    const store = await openStorage(storageOptions);
    const handling = Deferred.makeUnsafe<void>();
    const enteredWrite = Deferred.makeUnsafe<void>();
    const releaseWrite = Deferred.makeUnsafe<void>();
    let completing = false;
    let concurrentTransactions = 0;
    const transactions: TransactionService = {
      run: (work) =>
        Effect.suspend(() => {
          if (completing) concurrentTransactions++;
          return store.transactions.run((tx) =>
            work({
              ...tx,
              put: (namespace, id, value) =>
                tx.put(namespace, id, value).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      if (
                        namespace !== "service-executions" ||
                        !value ||
                        typeof value !== "object" ||
                        !("execution" in value) ||
                        typeof value.execution !== "string"
                      )
                        return;
                      const execution = JSON.parse(
                        value.execution,
                      ) as Execution;
                      if (execution.attempts.at(-1)?.state !== "completed")
                        return;
                      completing = true;
                      yield* Deferred.succeed(enteredWrite, undefined);
                      yield* Deferred.await(releaseWrite);
                      completing = false;
                    }),
                  ),
                ),
            }),
          );
        }),
    };
    const handler = defineEffectServiceHandler(
      { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
      () =>
        Deferred.await(handling).pipe(
          Effect.as({ eligible: { kind: "boolean", value: true } } as const),
        ),
    );
    const app = await createServer({
      transactions,
      examples: true,
      serviceHandlers: new Map([["check-amount", handler]]),
    });
    t.onTestFinished(async () => {
      await Effect.runPromise(Deferred.succeed(handling, undefined));
      await Effect.runPromise(Deferred.succeed(releaseWrite, undefined));
      await app.close();
      await store.close();
    });
    const admin = await signIn(
      await app.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    const { id } = await start(admin, await parallelModelId(admin), "40");
    await state(admin, id, "running");
    await Effect.runPromise(Deferred.succeed(handling, undefined));
    await Effect.runPromise(Deferred.await(enteredWrite));

    const closing = app.close();
    let closed = false;
    void closing.then(
      () => {
        closed = true;
      },
      () => {
        closed = true;
      },
    );
    try {
      // Wait past the grace period while the database transaction remains open.
      await delay(700);
      assert.equal(closed, false);
      assert.equal(concurrentTransactions, 0);
    } finally {
      await Effect.runPromise(Deferred.succeed(releaseWrite, undefined));
    }
    await closing;
    await store.close();

    const reopened = await createServer({ storage: storageOptions });
    t.onTestFinished(() => reopened.close());
    const after = await signIn(
      await reopened.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    const completed = await state(after, id, "completed");
    assert.equal(completed.attempts.length, 1);
    const attempt = completed.attempts[0];
    assert.ok(attempt);
    assert.deepEqual(
      (
        await json<{ result: unknown }>(
          await after(
            "GET",
            `/service-tasks/${completed.id}/attempts/${attempt.id}`,
          ),
        )
      ).result,
      { eligible: true },
    );
    assert.deepEqual(
      (await json<{ data: unknown }>(await after("GET", `/instances/${id}`)))
        .data,
      { amount: "40", eligible: true },
    );
  });
});

test("worker scope uses the Effect clock to bound external invocation grace", async (t) => {
  const { transactions, close } = await openStorage({
    kind: "sqlite",
    path: ":memory:",
  });
  t.onTestFinished(close);
  const bootstrap = await createServer({ transactions, examples: true });
  await bootstrap.close();

  await Effect.runPromise(
    transactions.run((tx) =>
      Effect.gen(function* () {
        const admin = yield* findAccountByUsername(tx, "admin");
        const model = (yield* listModels(tx)).find(
          ({ bpmnIdentity }) => bpmnIdentity.processId === "parallelReview",
        );
        assert.ok(admin && model);
        const [version] = yield* listModelVersions(tx, model);
        assert.ok(version);
        const instance = initializeInstance(version, admin.id, {
          amount: "40",
        });
        const progressed = yield* driveInstance(tx, instance, version);
        yield* saveProcessInstance(tx, progressed);
      }),
    ),
  );

  const startTime = 1_800_000_000_000;
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startTime);
      const invoked = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const handler = defineEffectServiceHandler(
        { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
        () =>
          Effect.andThen(
            Deferred.succeed(invoked, undefined),
            Effect.never,
          ).pipe(
            Effect.onInterrupt(() =>
              Effect.asVoid(Deferred.succeed(interrupted, undefined)),
            ),
          ),
      );
      const workerScope = yield* Scope.fork(yield* Effect.scope, "sequential");
      const runner = yield* Scope.provide(
        makeServiceRunner({
          transactions,
          handlers: new Map([["check-amount", handler]]),
        }),
        workerScope,
      );
      yield* runner.wake;
      yield* Deferred.await(invoked);

      const closing = yield* Effect.forkChild(
        Scope.close(workerScope, Exit.void),
        {
          startImmediately: true,
        },
      );
      yield* TestClock.adjust(499);
      assert.equal(yield* Deferred.isDone(interrupted), false);
      yield* TestClock.adjust(1);
      yield* Fiber.join(closing);
      assert.equal(yield* Deferred.isDone(interrupted), true);
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  );

  const [execution] = await Effect.runPromise(
    transactions.run(listServiceExecutions),
  );
  assert.ok(execution);
  const attempt = currentAttempt(execution);
  assert.equal(attempt.state, "unknown");
  assert.equal(attempt.startedAt, new Date(startTime).toISOString());
  assert.equal(attempt.endedAt, new Date(startTime + 500).toISOString());
});

serviceDispatchSuite("Effect", async ({ storage, serviceHandlers }) => {
  const handlers = new Map<string, ServiceHandler>();
  for (const [name, handler] of serviceHandlers) {
    handlers.set(name, {
      ...handler,
      invoke: (inputs, context) =>
        Effect.tryPromise({
          try: async () => handler.invoke(inputs, context),
          catch: (cause) => new ServiceInvocationError({ cause }),
        }),
    });
  }
  const app = await createServer({ storage, serviceHandlers: handlers });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return { origin, close: () => app.close() };
});
