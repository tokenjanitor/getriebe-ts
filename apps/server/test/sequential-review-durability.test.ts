import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PersistenceError } from "@getriebe/persistence";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { test } from "vitest";
import { launchCli } from "../../server-test/support/cli-fixture.ts";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  type Attempt,
  openReviewOrder,
} from "../../server-test/support/parallel-order.ts";
import {
  orderData,
  sequentialReviewXml,
  setupPurchasingReviewers,
} from "../../server-test/support/sequential-order.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import {
  getProcessInstance,
  type InstanceData,
  saveProcessInstance,
} from "../src/instances/repository.ts";
import { processTimer } from "../src/instances/timer-worker.ts";
import {
  CommitUnknown,
  type TransactionService,
} from "../src/persistence/transactions.ts";
import { listTasks } from "../src/worklist/repository.ts";
import { listen, openStorage } from "./fixture.ts";

const deadlineXml = readFileSync(
  new URL("./fixtures/sequential-review-deadline.bpmn", import.meta.url),
  "utf8",
);
const positions = ["Pos-10", "Pos-20", "Pos-30"];
const yes = { reviewVote: true };
const no = { reviewVote: false };

async function startReview(
  origin: string,
  orderPositions: readonly string[],
  xml = sequentialReviewXml,
) {
  const admin = await setupPurchasingReviewers(origin);
  const { modelId } = await json<{ modelId: string }>(
    await admin("POST", "/deployments", xml),
    201,
  );
  const requester = await signIn(origin, "requester");
  const { id } = await json<{ id: string }>(
    await requester("POST", `/models/${modelId}/instances`, {
      data: { ...orderData, orderPositions },
    }),
    201,
  );
  return openReviewOrder(origin, id);
}

type Order = Awaited<ReturnType<typeof startReview>>;

async function currentPosition(order: Order, index: number) {
  const { userTasks } = await order.details();
  const [task] = userTasks;
  assert.equal(userTasks.length, 1);
  assert.equal(task?.bpmnElementId, "reviewPosition");
  assert.ok(task.multiInstance);
  assert.equal(task.multiInstance.index, index);
  assert.equal(task.multiInstance.item, positions[index]);
  return { ...task, multiInstance: task.multiInstance };
}

durableStorageSuite("sequential reviews", (storage) => {
  test("restores a claimed position and the next position, and accepts concurrent retries once", async (t) => {
    const database = await storage(t);
    const original = launchCli(t, database, { examples: false });
    const origin = await original.origin();
    const first = await startReview(origin, positions);
    const firstTask = await currentPosition(first, 0);
    const firstAttempt = await first.claim(
      await signIn(origin, "purchasing-1"),
      firstTask.id,
    );
    const claimed = await currentPosition(first, 0);
    const recorded = await first.attempt(firstTask.id, firstAttempt.id);
    await original.stop();

    const restarted = launchCli(t, database, { examples: false });
    const secondOrigin = await restarted.origin();
    const second = await openReviewOrder(secondOrigin, first.id);
    const firstReviewer = await signIn(secondOrigin, "purchasing-1");
    assert.deepEqual(await currentPosition(second, 0), claimed);
    assert.deepEqual(
      await second.attempt(firstTask.id, firstAttempt.id),
      recorded,
    );
    const overlapping = await Promise.all([
      second.complete(firstReviewer, firstTask.id, firstAttempt.id, yes),
      second.complete(firstReviewer, firstTask.id, firstAttempt.id, yes),
    ]);
    assert.deepEqual(
      overlapping.map(({ status }) => status).sort(),
      [200, 409],
    );
    const rejected = overlapping.find(({ status }) => status === 409);
    assert.ok(rejected);
    await problem(rejected, 409, "task-not-open");
    const secondTask = await currentPosition(second, 1);
    assert.equal(
      secondTask.multiInstance.roundId,
      firstTask.multiInstance.roundId,
    );
    assert.equal((await second.details()).data.reviewVotes, undefined);
    await restarted.stop();

    const resumed = launchCli(t, database, { examples: false });
    const resumedOrigin = await resumed.origin();
    const final = await openReviewOrder(resumedOrigin, first.id);
    const secondReviewer = await signIn(resumedOrigin, "purchasing-2");
    assert.deepEqual(await currentPosition(final, 1), secondTask);
    assert.deepEqual(
      (await final.attempt(firstTask.id, firstAttempt.id)).result,
      yes,
    );
    assert.equal(
      (await final.history(firstTask.id)).filter(
        ({ event }) => event === "completed",
      ).length,
      1,
    );
    const secondAttempt = await final.claim(secondReviewer, secondTask.id);
    await json(
      await final.complete(secondReviewer, secondTask.id, secondAttempt.id, no),
    );
    const thirdTask = await currentPosition(final, 2);
    assert.equal((await final.details()).data.reviewVotes, undefined);
    const thirdAttempt = await final.claim(secondReviewer, thirdTask.id);
    await json(
      await final.complete(secondReviewer, thirdTask.id, thirdAttempt.id, yes),
    );
    const finished = await final.details();
    assert.deepEqual(finished.data.reviewVotes, [true, false, true]);
    assert.deepEqual(
      finished.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      ["reviseOrder"],
    );
    await resumed.stop();

    const readback = launchCli(t, database, { examples: false });
    const restored = await openReviewOrder(await readback.origin(), first.id);
    assert.deepEqual(await restored.details(), finished);
    assert.deepEqual(
      (await restored.attempt(secondTask.id, secondAttempt.id)).result,
      no,
    );
    assert.deepEqual(
      (await restored.attempt(thirdTask.id, thirdAttempt.id)).result,
      yes,
    );
  });

  test("rolls back the vote, history and resulting workflow changes together", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    let abortFor: string | undefined;
    const uncertain = new CommitUnknown({
      cause: new PersistenceError("commit-unknown", "test acknowledgment loss"),
    });
    const transactions: TransactionService = {
      run(work) {
        return store.transactions.run((tx) =>
          Effect.gen(function* () {
            let pendingCompletion = false;
            const result = yield* work({
              ...tx,
              get(namespace, id) {
                if (namespace === "user-tasks" && id === abortFor)
                  pendingCompletion = true;
                return tx.get(namespace, id);
              },
            });
            if (pendingCompletion) return yield* uncertain;
            return result;
          }),
        );
      },
    };
    const { origin } = await listen(t, { transactions });
    const order = await startReview(origin, positions.slice(0, 2));
    const actor = await signIn(origin, "purchasing-1");
    for (const index of [0, 1]) {
      const task = await currentPosition(order, index);
      const attempt = await order.claim(actor, task.id);
      const before = await order.details();
      const history = await order.history(task.id);
      abortFor = task.id;
      await problem(
        await order.complete(actor, task.id, attempt.id, no),
        503,
        "commit-unknown",
      );
      abortFor = undefined;
      assert.deepEqual(await order.details(), before);
      assert.deepEqual(await order.history(task.id), history);
      assert.equal((await order.attempt(task.id, attempt.id)).state, "current");
      await json(await order.complete(actor, task.id, attempt.id, no));
      assert.equal(
        (await order.history(task.id)).filter(
          ({ event }) => event === "completed",
        ).length,
        1,
      );
    }
    const final = await order.details();
    assert.deepEqual(final.data.reviewVotes, [false, false]);
    assert.deepEqual(
      final.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      ["reviseOrder"],
    );
  });

  test("keeps a conflict on its attempt and preserves the round across renewal", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    const { origin } = await listen(t, { transactions: store.transactions });
    const order = await startReview(origin, positions.slice(0, 2));
    const actor = await signIn(origin, "purchasing-1");
    const first = await currentPosition(order, 0);
    const firstAttempt = await order.claim(actor, first.id);
    await json(await order.complete(actor, first.id, firstAttempt.id, yes));
    const second = await currentPosition(order, 1);
    const attempt = await order.claim(actor, second.id);
    const updateData = (patch: InstanceData) =>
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
    await updateData({ currency: "USD" });
    await problem(
      await order.complete(actor, second.id, attempt.id, no),
      409,
      "data-conflict",
    );
    await problem(
      await actor("POST", `/tasks/${second.id}/attempts`),
      409,
      "data-conflict",
    );
    await updateData({ currency: "EUR" });
    await problem(
      await order.complete(actor, second.id, attempt.id, no),
      409,
      "data-conflict",
    );
    assert.equal((await order.details()).data.reviewVotes, undefined);
    const replacement = await json<Attempt>(
      await actor("POST", `/tasks/${second.id}/attempts`),
      201,
    );
    assert.notEqual(replacement.id, attempt.id);
    assert.deepEqual(replacement.inputs, attempt.inputs);
    const renewed = await currentPosition(order, 1);
    assert.equal(renewed.id, second.id);
    assert.deepEqual(renewed.role, second.role);
    assert.deepEqual(renewed.multiInstance, second.multiInstance);
    await problem(
      await order.complete(actor, second.id, attempt.id, yes),
      409,
      "task-attempt-not-current",
    );
    await json(await order.complete(actor, second.id, replacement.id, no));
    const rejected = await order.details();
    assert.deepEqual(rejected.data.reviewVotes, [true, false]);
    const [revision] = rejected.userTasks;
    assert.equal(revision?.bpmnElementId, "reviseOrder");
    const edit = await order.claim(order.requester, revision.id);
    await json(
      await order.complete(order.requester, revision.id, edit.id, {
        amount: "250",
      }),
    );

    const fresh = await currentPosition(order, 0);
    assert.notEqual(fresh.id, first.id);
    assert.notEqual(fresh.multiInstance.roundId, first.multiInstance.roundId);
    const freshAttempt = await order.claim(actor, fresh.id);
    assert.notEqual(freshAttempt.id, firstAttempt.id);
    assert.equal(freshAttempt.inputs.amount, "250");
    await json(await order.complete(actor, fresh.id, freshAttempt.id, yes));
    const next = await currentPosition(order, 1);
    assert.notEqual(next.id, second.id);
    assert.deepEqual((await order.details()).data.reviewVotes, [true, false]);
    const nextAttempt = await order.claim(actor, next.id);
    assert.equal(nextAttempt.inputs.amount, "250");
    await json(await order.complete(actor, next.id, nextAttempt.id, yes));
    assert.deepEqual((await order.details()).data.reviewVotes, [true, true]);
  });

  test.for(["deadline", "last vote"] as const)(
    "handles the %s committing before its competing transition",
    async (winner, t) => {
      const store = await openStorage(await storage(t));
      t.onTestFinished(store.close);
      const { origin } = await listen(t, { transactions: store.transactions });
      const order = await startReview(
        origin,
        winner === "deadline" ? positions : positions.slice(0, 2),
        deadlineXml,
      );
      const actor = await signIn(origin, "purchasing-1");
      const first = await currentPosition(order, 0);
      const firstAttempt = await order.claim(actor, first.id);
      await json(await order.complete(actor, first.id, firstAttempt.id, yes));
      const second = await currentPosition(order, 1);
      assert.deepEqual(
        second.scopePath?.map(({ bpmnElementId }) => bpmnElementId),
        ["positionReview"],
      );
      assert.ok(second.dueAt);
      const dueAt = Date.parse(second.dueAt);
      const attempt = await order.claim(actor, second.id);
      const [timer] = await Effect.runPromise(
        store.transactions.run((tx) => {
          assert.ok(tx.timers);
          return tx.timers.list(dueAt, 2);
        }),
      );
      assert.ok(timer?.kind === "workflow");
      const fireDeadline = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(dueAt);
            return yield* store.transactions.run((tx) =>
              processTimer(tx, timer),
            );
          }).pipe(Effect.provide(TestClock.layer())),
        );

      if (winner === "deadline") {
        assert.equal(await fireDeadline(), "fired");
        await problem(
          await order.complete(actor, second.id, attempt.id, yes),
          409,
          "task-withdrawn",
        );
        assert.equal(
          (await order.attempt(second.id, attempt.id)).state,
          "withdrawn",
        );
        assert.equal(
          (await order.history(second.id)).filter(
            ({ event }) => event === "withdrawn",
          ).length,
          1,
        );
        assert.equal((await order.details()).data.reviewVotes, undefined);
      } else {
        await json(await order.complete(actor, second.id, attempt.id, yes));
        assert.equal(await fireDeadline(), "ignored");
        assert.deepEqual((await order.details()).data.reviewVotes, [
          true,
          true,
        ]);
      }
      assert.deepEqual(
        (await order.attempt(first.id, firstAttempt.id)).result,
        yes,
      );
      const final = await order.details();
      assert.equal(final.status, "completed");
      assert.deepEqual(final.userTasks, []);
      const all = await Effect.runPromise(store.transactions.run(listTasks));
      assert.deepEqual(
        all
          .filter(({ instanceId }) => instanceId === order.id)
          .map(({ multiInstance, state }) => [multiInstance?.item, state])
          .sort(),
        [
          ["Pos-10", "completed"],
          ["Pos-20", winner === "deadline" ? "withdrawn" : "completed"],
        ],
      );
    },
  );
});
