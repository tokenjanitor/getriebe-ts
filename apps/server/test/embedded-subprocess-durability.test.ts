import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { test, vi } from "vitest";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  newParallelOrder,
  openParallelOrder,
} from "../../server-test/support/parallel-order.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { demoServiceHandlers } from "../src/demo.ts";
import { makeServer } from "../src/index.ts";
import type { TransactionService } from "../src/persistence/transactions.ts";
import { openStorage } from "./fixture.ts";

const xml = readFileSync(
  new URL("./fixtures/nested-review-with-evidence.bpmn", import.meta.url),
  "utf8",
);
const startTime = 1_800_000_000_000;

const app = Effect.fn("EmbeddedSubProcessTest.app")(function* (
  transactions: TransactionService,
) {
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const server = yield* Scope.provide(
    makeServer({ transactions, serviceHandlers: demoServiceHandlers }),
    scope,
  );
  const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
  return { origin, close: Scope.close(scope, Exit.void) };
});

type Order = Awaited<ReturnType<typeof openParallelOrder>>;

async function complete(
  order: Order,
  actor: HttpClient,
  taskId: string,
  result: object,
) {
  const attempt = await order.claim(actor, taskId);
  await json(await order.complete(actor, taskId, attempt.id, result));
  return attempt;
}

async function onlyTask(order: Order, node: string) {
  const details = await order.details();
  assert.deepEqual(
    details.userTasks.map(({ bpmnElementId }) => bpmnElementId),
    [node],
  );
  const [task] = details.userTasks;
  assert.ok(task);
  return task;
}

function awaitResult(
  order: Order,
  approved: boolean,
  expectedNode = "checkEvidence",
) {
  return vi.waitFor(async () => {
    const details = await order.details();
    assert.equal(details.data.approved, approved);
    assert.equal(details.data.reviewVotes, undefined);
    return onlyTask(order, expectedNode);
  });
}

durableStorageSuite("nested subprocesses", (storage) => {
  test("restores nested review votes and internal deadlines and continues once per round", async (t) => {
    const options = await storage(t);
    let store = await openStorage(options);
    t.onTestFinished(() => store.close());
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime);
        const first = yield* app(store.transactions);
        const order = yield* Effect.promise(() =>
          newParallelOrder(first.origin, ["budget", "einkauf"], xml),
        );
        const initial = yield* Effect.promise(async () => {
          const budget = await order.member("budget");
          const purchasing = await order.member("einkauf");
          const evidence = (await order.details()).userTasks.find(
            ({ bpmnElementId }) => bpmnElementId === "checkEvidence",
          );
          assert.ok(evidence);
          assert.deepEqual(
            budget.scopePath?.map(({ bpmnElementId }) => bpmnElementId),
            ["evidenceRound", "reviewRound"],
          );
          assert.deepEqual(purchasing.scopePath, budget.scopePath);
          assert.deepEqual(evidence.scopePath, budget.scopePath?.slice(0, 1));
          assert.equal(
            evidence.dueAt,
            new Date(startTime + 60_000).toISOString(),
          );
          const actor = await order.reviewer("budget");
          const vote = await complete(order, actor, budget.id, {
            reviewVote: false,
          });
          assert.equal(vote.inputs.amount, "125.5");
          assert.equal((await order.details()).data.approved, undefined);
          return { budget, evidence, purchasing, vote };
        });
        yield* first.close;
        yield* Effect.promise(store.close);
        yield* TestClock.adjust(1_000);

        store = yield* Effect.promise(() => openStorage(options));
        const second = yield* app(store.transactions);
        const restored = yield* Effect.promise(() =>
          openParallelOrder(second.origin, order.id),
        );
        yield* Effect.promise(async () => {
          assert.deepEqual(
            await restored.member("einkauf"),
            initial.purchasing,
          );
          assert.deepEqual(
            (await restored.details()).userTasks.find(
              ({ id }) => id === initial.evidence.id,
            ),
            initial.evidence,
          );
          assert.deepEqual(
            (await restored.attempt(initial.budget.id, initial.vote.id)).result,
            { reviewVote: false },
          );
          const history = await restored.history(initial.budget.id);
          const [completed] = history.filter(
            ({ event }) => event === "completed",
          );
          assert.deepEqual(completed?.scopePath, initial.budget.scopePath);
          assert.equal((await restored.details()).data.reviewVotes, undefined);
        });
        yield* TestClock.adjust(59_000);
        const turned = yield* Effect.promise(async () => {
          const waiver = await vi.waitFor(async () => {
            const { userTasks } = await restored.details();
            const found = userTasks.find(
              ({ bpmnElementId }) => bpmnElementId === "recordWaiver",
            );
            assert.ok(found);
            assert.equal(userTasks.length, 2);
            return found;
          });
          assert.deepEqual(
            await restored.member("einkauf"),
            initial.purchasing,
          );
          assert.deepEqual(waiver.scopePath, initial.evidence.scopePath);
          await complete(
            restored,
            await restored.reviewer("einkauf"),
            initial.purchasing.id,
            { reviewVote: true },
          );
          assert.deepEqual(
            await awaitResult(restored, false, "recordWaiver"),
            waiver,
          );
          const [service] = (await restored.details()).serviceTasks;
          assert.equal(service?.state, "completed");
          assert.deepEqual(service.scopePath, initial.budget.scopePath);
          const history = await restored.history(initial.evidence.id);
          const [withdrawal] = history.filter(
            ({ event }) => event === "withdrawn",
          );
          assert.deepEqual(withdrawal?.scopePath, initial.evidence.scopePath);
          await complete(restored, restored.requester, waiver.id, {});
          const revise = await onlyTask(restored, "reviseOrder");
          assert.equal(revise.scopePath, undefined);
          await complete(restored, restored.requester, revise.id, {
            amount: "250",
          });

          const freshBudget = await restored.member("budget");
          const freshPurchasing = await restored.member("einkauf");
          assert.notEqual(freshBudget.id, initial.budget.id);
          assert.notEqual(
            freshBudget.multiInstance.roundId,
            initial.budget.multiInstance.roundId,
          );
          assert.notEqual(
            freshBudget.scopePath?.[0]?.id,
            initial.budget.scopePath?.[0]?.id,
          );
          assert.notEqual(
            freshBudget.scopePath?.[1]?.id,
            initial.budget.scopePath?.[1]?.id,
          );
          assert.deepEqual(freshBudget.scopePath, freshPurchasing.scopePath);
          const budget = await restored.reviewer("budget");
          const purchasing = await restored.reviewer("einkauf");
          await problem(
            await restored.complete(
              budget,
              initial.budget.id,
              initial.vote.id,
              { reviewVote: true },
            ),
            409,
            "task-not-open",
          );
          const budgetAttempt = await restored.claim(budget, freshBudget.id);
          const purchasingAttempt = await restored.claim(
            purchasing,
            freshPurchasing.id,
          );
          assert.equal(budgetAttempt.inputs.amount, "250");
          assert.equal(purchasingAttempt.inputs.amount, "250");
          const responses = await Promise.all([
            restored.complete(budget, freshBudget.id, budgetAttempt.id, {
              reviewVote: true,
            }),
            restored.complete(
              purchasing,
              freshPurchasing.id,
              purchasingAttempt.id,
              { reviewVote: true },
            ),
          ]);
          await Promise.all(responses.map((response) => json(response)));
          const freshEvidence = await awaitResult(restored, true);
          assert.deepEqual(
            freshEvidence.scopePath,
            freshBudget.scopePath?.slice(0, 1),
          );
          const reviewer = await signIn(second.origin, "reviewer");
          const evidenceResult = await complete(
            restored,
            reviewer,
            freshEvidence.id,
            { note: "Verified" },
          );
          await problem(
            await restored.complete(
              reviewer,
              freshEvidence.id,
              evidenceResult.id,
              { note: "Replay" },
            ),
            409,
            "task-not-open",
          );
          const confirmation = await onlyTask(restored, "confirmOrder");
          assert.equal(confirmation.scopePath, undefined);
          assert.deepEqual((await restored.details()).data, {
            amount: "250",
            reviewKinds: ["budget", "einkauf"],
            approved: true,
          });
          return confirmation;
        });
        yield* second.close;
        yield* Effect.promise(store.close);

        store = yield* Effect.promise(() => openStorage(options));
        const third = yield* app(store.transactions);
        yield* Effect.promise(async () => {
          const resumed = await openParallelOrder(third.origin, order.id);
          const confirmation = await onlyTask(resumed, "confirmOrder");
          assert.deepEqual(confirmation, turned);
          await complete(
            resumed,
            await signIn(third.origin, "reviewer"),
            confirmation.id,
            {},
          );
          assert.equal((await resumed.details()).status, "completed");
        });
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  });
});
