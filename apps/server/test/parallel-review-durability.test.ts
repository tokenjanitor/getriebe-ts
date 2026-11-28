import assert from "node:assert/strict";
import { PersistenceError } from "@getriebe/persistence";
import { Effect } from "effect";
import { test } from "vitest";
import { launchCli } from "../../server-test/support/cli-fixture.ts";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  newParallelOrder,
  openParallelOrder,
  parallelReviewXml,
} from "../../server-test/support/parallel-order.ts";
import {
  isLoopbackPostgres,
  postgresCommitRelay,
} from "../../server-test/support/postgres-commit-relay.ts";
import {
  durableStorageSuite,
  postgresStorage,
  postgresUrl,
} from "../../server-test/support/storage-fixture.ts";
import {
  getProcessInstance,
  saveProcessInstance,
} from "../src/instances/repository.ts";
import {
  CommitUnknown,
  StorageConflict,
  type TransactionService,
} from "../src/persistence/transactions.ts";
import { listen, openStorage } from "./fixture.ts";

const yes = { reviewVote: true };
const no = { reviewVote: false };

durableStorageSuite("parallel reviews", (storage) => {
  test("restores pending votes, starts a distinct revision round and rejects old completions", async (t) => {
    const database = await storage(t);
    const firstRun = launchCli(t, database, { examples: false });
    const first = await newParallelOrder(await firstRun.origin(), [
      "compliance",
      "budget",
      "einkauf",
    ]);
    const purchasing = await first.reviewer("einkauf");
    const purchasingTask = await first.member("einkauf");
    const vote = await first.claim(purchasing, purchasingTask.id);
    await json(
      await first.complete(purchasing, purchasingTask.id, vote.id, no),
    );
    const compliance = await first.reviewer("compliance");
    const { user } = await json<{ user: { id: string } }>(
      await compliance("GET", "/profile"),
    );
    await json(
      await first.admin("PUT", `/users/${user.id}/roles`, { roles: [] }),
    );
    const complianceInbox = await json<{ items: unknown[] }>(
      await compliance("GET", `/worklist?instanceId=${first.id}`),
    );
    assert.deepEqual(complianceInbox.items, []);
    const budgetTask = await first.member("budget");
    const complianceTask = await first.member("compliance");
    assert.equal((await first.details()).data.reviewVotes, undefined);
    await firstRun.stop();

    const secondRun = launchCli(t, database, { examples: false });
    const secondOrigin = await secondRun.origin();
    const second = await openParallelOrder(secondOrigin, first.id);
    assert.deepEqual(await second.member("budget"), budgetTask);
    assert.deepEqual(await second.member("compliance"), complianceTask);
    assert.deepEqual(
      (await second.attempt(purchasingTask.id, vote.id)).result,
      no,
    );
    await json(
      await second.admin("PUT", `/users/${user.id}/roles`, {
        roles: ["compliance-reviewer"],
      }),
    );
    for (const kind of ["budget", "compliance"] as const) {
      const actor = await second.reviewer(kind);
      const task = await second.member(kind);
      const attempt = await second.claim(actor, task.id);
      assert.equal(attempt.inputs.amount, "125.5");
      await json(await second.complete(actor, task.id, attempt.id, yes));
    }
    const rejected = await second.details();
    assert.deepEqual(rejected.data.reviewVotes, [true, true, false]);
    const [revise] = rejected.userTasks;
    assert.equal(rejected.userTasks.length, 1);
    assert.equal(revise?.bpmnElementId, "reviseOrder");
    const revision = await second.claim(second.requester, revise.id);
    await json(
      await second.complete(second.requester, revise.id, revision.id, {
        amount: "250",
      }),
    );
    const refreshed = await second.details();
    assert.equal(refreshed.userTasks.length, 3);
    assert.ok(
      refreshed.userTasks.every(
        ({ multiInstance }) =>
          multiInstance?.roundId !== purchasingTask.multiInstance.roundId,
      ),
    );
    const oldActor = await second.reviewer("einkauf");
    await problem(
      await second.complete(oldActor, purchasingTask.id, vote.id, yes),
      409,
      "task-not-open",
    );

    for (const kind of ["compliance", "einkauf", "budget"] as const) {
      const actor = await second.reviewer(kind);
      const task = await second.member(kind);
      assert.ok(
        ![purchasingTask.id, budgetTask.id, complianceTask.id].includes(
          task.id,
        ),
      );
      const attempt = await second.claim(actor, task.id);
      assert.equal(attempt.inputs.amount, "250");
      await json(await second.complete(actor, task.id, attempt.id, yes));
    }
    await secondRun.stop();

    const finalRun = launchCli(t, database, { examples: false });
    const final = await openParallelOrder(await finalRun.origin(), first.id);
    assert.equal((await final.details()).status, "completed");
    assert.deepEqual((await final.details()).data.reviewVotes, [
      true,
      true,
      true,
    ]);
    assert.deepEqual((await final.details()).userTasks, []);
    assert.equal(
      (await final.history(purchasingTask.id)).filter(
        ({ event }) => event === "completed",
      ).length,
      1,
    );
    assert.deepEqual(
      (await final.attempt(purchasingTask.id, vote.id)).result,
      no,
    );
  });

  test("two overlapping sessions commit independent votes exactly once", async (t) => {
    const database = await storage(t);
    const store = await openStorage(database);
    t.onTestFinished(store.close);
    let activeInstance: string | undefined;
    let started = 0;
    let reads = 0;
    const entered = Promise.withResolvers<void>();
    const snapshots = Promise.withResolvers<void>();
    const transactions: TransactionService = {
      run(work) {
        return Effect.suspend(() => {
          const instanceId = activeInstance;
          if (instanceId === undefined) return store.transactions.run(work);
          if (++started === 2) entered.resolve();
          return store.transactions.run((tx) =>
            work({
              ...tx,
              get(namespace, id) {
                const result = tx.get(namespace, id);
                if (namespace !== "process-instances" || id !== instanceId)
                  return result;
                return Effect.tap(result, () => {
                  if (++reads === 2) snapshots.resolve();
                  return Effect.promise(() =>
                    database.kind === "postgres"
                      ? snapshots.promise
                      : entered.promise,
                  );
                });
              },
            }),
          );
        });
      },
    };
    const { origin } = await listen(t, { transactions });
    const order = await newParallelOrder(origin);
    const budget = await order.reviewer("budget");
    const purchasing = await order.reviewer("einkauf");
    const a = await order.member("budget");
    const b = await order.member("einkauf");
    const aAttempt = await order.claim(budget, a.id);
    const bAttempt = await order.claim(purchasing, b.id);
    activeInstance = order.id;
    const replies = await Promise.all([
      order.complete(budget, a.id, aAttempt.id, yes),
      order.complete(purchasing, b.id, bAttempt.id, no),
    ]);
    activeInstance = undefined;
    for (const reply of replies) await json(reply);
    assert.ok(reads >= 2);
    if (database.kind === "postgres")
      assert.ok(
        reads >= 3,
        "one transaction rereads after its serialization abort",
      );
    const result = await order.details();
    assert.deepEqual(result.data.reviewVotes, [true, false]);
    assert.deepEqual(
      result.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      ["reviseOrder"],
    );
    await problem(
      await order.complete(budget, a.id, aAttempt.id, no),
      409,
      "task-not-open",
    );
    for (const task of [a, b]) {
      assert.equal(
        (await order.history(task.id)).filter(
          ({ event }) => event === "completed",
        ).length,
        1,
      );
    }
  });

  test("a known final rollback is retried and the readback reports the durable state", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    const rollback = new StorageConflict({
      cause: new PersistenceError("conflict", "forced adapter abort"),
    });
    const unknown = new CommitUnknown({
      cause: new PersistenceError(
        "commit-unknown",
        "forced uncertain acknowledgment",
      ),
    });
    let target: string | undefined;
    let forced: "aborted" | "applied" | undefined;
    let completions = 0;
    const transactions: TransactionService = {
      run(work) {
        return Effect.suspend(() => {
          let finalVote = false;
          const execution = store.transactions.run((tx) =>
            Effect.gen(function* () {
              const value = yield* work({
                ...tx,
                get(namespace, id) {
                  if (
                    namespace === "user-tasks" &&
                    id === target &&
                    !finalVote
                  ) {
                    finalVote = true;
                    completions++;
                  }
                  return tx.get(namespace, id);
                },
              });
              if (finalVote && forced === "aborted") {
                if (completions === 1) return yield* rollback;
                return yield* unknown;
              }
              return value;
            }),
          );
          return execution.pipe(
            Effect.flatMap((value) =>
              finalVote && forced === "applied"
                ? Effect.fail(unknown)
                : Effect.succeed(value),
            ),
          );
        });
      },
    };
    const { origin } = await listen(t, { transactions });
    const order = await newParallelOrder(origin);
    const a = await order.member("budget");
    const b = await order.member("einkauf");
    const aActor = await order.reviewer("budget");
    const bActor = await order.reviewer("einkauf");
    const first = await order.claim(aActor, a.id);
    const last = await order.claim(bActor, b.id);
    await json(await order.complete(aActor, a.id, first.id, yes));
    const before = await order.details();
    target = b.id;
    forced = "aborted";
    await problem(
      await order.complete(bActor, b.id, last.id, yes),
      503,
      "commit-unknown",
    );
    target = undefined;
    assert.equal(completions, 2);
    assert.deepEqual(await order.details(), before);
    assert.equal((await order.attempt(b.id, last.id)).state, "current");
    assert.equal(
      (await order.history(b.id)).filter(({ event }) => event === "completed")
        .length,
      0,
    );

    target = b.id;
    forced = "applied";
    await problem(
      await order.complete(bActor, b.id, last.id, yes),
      503,
      "commit-unknown",
    );
    target = undefined;
    assert.equal(completions, 3);
    assert.equal((await order.attempt(b.id, last.id)).state, "completed");
    assert.deepEqual((await order.attempt(b.id, last.id)).result, yes);
    assert.deepEqual((await order.details()).data.reviewVotes, [true, true]);
    assert.equal((await order.details()).status, "completed");
    assert.equal(
      (await order.history(b.id)).filter(({ event }) => event === "completed")
        .length,
      1,
    );
  });

  test("checks frozen shared inputs and keeps role eligibility current", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    const { origin } = await listen(t, { transactions: store.transactions });
    const xml = parallelReviewXml.replace(
      '<bpmn:dataObject id="amount"',
      '<bpmn:dataObject id="unrelated" itemSubjectRef="ReviewKind" /><bpmn:dataObject id="amount"',
    );
    const order = await newParallelOrder(origin, undefined, xml);
    const a = await order.member("budget");
    const b = await order.member("einkauf");
    const purchasing = await order.reviewer("einkauf");
    const budget = await order.reviewer("budget");
    const { user } = await json<{ user: { id: string } }>(
      await budget("GET", "/profile"),
    );
    await problem(
      await purchasing("POST", `/tasks/${a.id}/claim`),
      403,
      "forbidden",
    );
    const initial = await order.claim(budget, a.id);
    await json(await budget("POST", `/tasks/${a.id}/release`));
    await order.claim(budget, a.id);
    await json(
      await order.admin("PUT", `/users/${user.id}/roles`, { roles: [] }),
    );
    const releases = (await order.history(a.id)).filter(
      ({ event }) => event === "released",
    );
    assert.deepEqual(
      releases.map(({ reason }) => reason),
      ["manual", "role_revoked"],
    );
    await json(
      await order.admin("POST", "/users", {
        username: "both",
        password: "both",
        roles: ["budget-reviewer", "purchasing-reviewer"],
      }),
      201,
    );
    const both = await signIn(origin, "both");
    assert.equal((await order.claim(both, a.id)).id, initial.id);
    const second = await order.claim(both, b.id);
    await problem(
      await order.complete(budget, a.id, initial.id, yes),
      403,
      "forbidden",
    );

    const changeData = (patch: Record<string, string>) =>
      Effect.runPromise(
        store.transactions.run((tx) =>
          Effect.gen(function* () {
            const instance = yield* getProcessInstance(tx, order.id);
            assert.ok(instance);
            yield* saveProcessInstance(tx, {
              ...instance,
              data: { ...instance.data, ...patch },
              dataVersion: instance.dataVersion + 1,
            });
          }),
        ),
      );
    await changeData({ unrelated: "updated" });
    await json(await order.complete(both, a.id, initial.id, yes));
    await changeData({ amount: "999" });
    await problem(
      await order.complete(both, b.id, second.id, yes),
      409,
      "data-conflict",
    );
    await problem(
      await both("POST", `/tasks/${b.id}/attempts`),
      409,
      "data-conflict",
    );
    assert.equal((await order.details()).data.reviewVotes, undefined);

    await changeData({ amount: "125.5" });
    const renewed = await json<{ id: string; inputs: object }>(
      await both("POST", `/tasks/${b.id}/attempts`),
      201,
    );
    assert.notEqual(renewed.id, second.id);
    assert.deepEqual(renewed.inputs, {
      amount: "125.5",
      reviewKind: "einkauf",
    });
    assert.deepEqual(
      (await order.member("einkauf")).multiInstance,
      b.multiInstance,
    );
    await json(await order.complete(both, b.id, renewed.id, yes));
    assert.deepEqual((await order.details()).data.reviewVotes, [true, true]);
    assert.deepEqual(
      (await order.history(b.id)).map(({ event }) => event),
      ["created", "claimed", "data_conflict", "attempt_started", "completed"],
    );
  });
});

test.skipIf(postgresUrl === undefined || !isLoopbackPostgres(postgresUrl))(
  "a PostgreSQL transport loss after the final vote requires attempt readback",
  async (t) => {
    const database = await postgresStorage(t);
    const relay = await postgresCommitRelay(t, database.connectionString);
    const { origin } = await listen(t, {
      storage: { kind: "postgres", connectionString: relay.connectionString },
    });
    const order = await newParallelOrder(origin);
    const a = await order.member("budget");
    const b = await order.member("einkauf");
    const aActor = await order.reviewer("budget");
    const bActor = await order.reviewer("einkauf");
    const first = await order.claim(aActor, a.id);
    const last = await order.claim(bActor, b.id);
    await json(await order.complete(aActor, a.id, first.id, yes));
    relay.interrupt("committed");
    await problem(
      await order.complete(bActor, b.id, last.id, yes),
      503,
      "commit-unknown",
    );
    assert.equal(relay.outcome(), "committed");
    assert.equal((await order.attempt(b.id, last.id)).state, "completed");
    assert.deepEqual((await order.details()).data.reviewVotes, [true, true]);
    assert.equal((await order.details()).status, "completed");
  },
);
