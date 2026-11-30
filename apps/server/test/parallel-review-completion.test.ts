import assert from "node:assert/strict";
import { test } from "vitest";
import { json, problem } from "../../server-test/support/http-client.ts";
import {
  newParallelOrder,
  parallelReviewWithCompletion,
} from "../../server-test/support/parallel-order.ts";
import { sqliteStorage } from "../../server-test/support/storage-fixture.ts";
import { listen, openStorage } from "./fixture.ts";

test.for([false, true])(
  "a parallel veto publishes input-ordered votes before a new round ending with %s",
  async (lastVote, t) => {
    const store = await openStorage(await sqliteStorage(t));
    t.onTestFinished(store.close);
    const { origin } = await listen(t, { transactions: store.transactions });
    const order = await newParallelOrder(
      origin,
      ["budget", "einkauf", "compliance"],
      parallelReviewWithCompletion(),
    );
    const compliance = await order.reviewer("compliance");
    const complianceTask = await order.member("compliance");
    const approved = await order.claim(compliance, complianceTask.id);
    await json(
      await order.complete(compliance, complianceTask.id, approved.id, {
        reviewVote: true,
      }),
    );
    assert.equal((await order.details()).data.reviewVotes, undefined);

    const purchasing = await order.reviewer("einkauf");
    const purchasingTask = await order.member("einkauf");
    const pending = await order.claim(purchasing, purchasingTask.id);
    const budget = await order.reviewer("budget");
    const budgetTask = await order.member("budget");
    const deciding = await order.claim(budget, budgetTask.id);
    await problem(
      await order.complete(budget, budgetTask.id, "old-attempt", {
        reviewVote: false,
      }),
      409,
      "task-attempt-not-current",
    );
    await problem(
      await order.complete(budget, budgetTask.id, deciding.id, {
        reviewVote: "false",
      }),
      422,
      "invalid-data",
    );
    assert.equal((await order.details()).data.reviewVotes, undefined);
    await json(
      await order.complete(budget, budgetTask.id, deciding.id, {
        reviewVote: false,
      }),
    );

    const rejected = await order.details();
    assert.deepEqual(rejected.data.reviewVotes, [false, true]);
    const pendingTask = await json<{ state: string }>(
      await purchasing("GET", `/tasks/${purchasingTask.id}`),
    );
    assert.equal(pendingTask.state, "withdrawn");
    assert.equal(
      (await order.attempt(purchasingTask.id, pending.id)).state,
      "withdrawn",
    );
    const withdrawal = (await order.history(purchasingTask.id)).find(
      ({ event }) => event === "withdrawn",
    );
    assert.equal(withdrawal?.reason, "completion_condition");
    assert.equal(
      (await order.history(budgetTask.id)).find(
        ({ event }) => event === "completed",
      )?.reason,
      "completion_condition",
    );
    await problem(
      await order.complete(purchasing, purchasingTask.id, pending.id, {
        reviewVote: true,
      }),
      409,
      "task-withdrawn",
    );
    const inbox = await json<{ items: unknown[] }>(
      await purchasing("GET", `/worklist?instanceId=${order.id}`),
    );
    assert.deepEqual(inbox.items, []);
    const [revision] = rejected.userTasks.filter(
      ({ state }) => state === "open",
    );
    assert.ok(revision);
    assert.deepEqual(
      rejected.userTasks
        .filter(({ state }) => state === "open")
        .map(({ bpmnElementId }) => bpmnElementId),
      ["reviseOrder"],
    );

    const attempt = await order.claim(order.requester, revision.id);
    await json(
      await order.complete(order.requester, revision.id, attempt.id, {
        amount: "130",
      }),
    );
    assert.deepEqual((await order.details()).data.reviewVotes, [false, true]);
    for (const [kind, vote] of [
      ["einkauf", true],
      ["compliance", true],
      ["budget", lastVote],
    ] as const) {
      const actor = await order.reviewer(kind);
      const member = await order.member(kind);
      const current = await order.claim(actor, member.id);
      assert.deepEqual((await order.details()).data.reviewVotes, [false, true]);
      await json(
        await order.complete(actor, member.id, current.id, {
          reviewVote: vote,
        }),
      );
    }
    const finished = await order.details();
    assert.deepEqual(finished.data.reviewVotes, [lastVote, true, true]);
    assert.deepEqual(
      finished.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      lastVote ? [] : ["reviseOrder"],
    );
    assert.equal(finished.status, lastVote ? "completed" : "active");
  },
);

test("a Completion Condition evaluation error leaves the vote and attempts pending", async (t) => {
  const store = await openStorage(await sqliteStorage(t));
  t.onTestFinished(store.close);
  const { origin } = await listen(t, { transactions: store.transactions });
  const order = await newParallelOrder(
    origin,
    undefined,
    parallelReviewWithCompletion("reviewVote and (1 / 0 = 1)"),
  );
  const actor = await order.reviewer("budget");
  const task = await order.member("budget");
  const attempt = await order.claim(actor, task.id);
  const before = await order.details();
  await problem(
    await order.complete(actor, task.id, attempt.id, { reviewVote: true }),
    422,
    "multi-instance-completion-condition-error",
  );
  const after = await order.details();
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.userTasks, before.userTasks);
  assert.equal((await order.attempt(task.id, attempt.id)).state, "current");
  assert.ok(
    after.issues.some(
      ({ type, taskId, bpmnElementId }) =>
        type.endsWith("/multi-instance-completion-condition-error") &&
        taskId === task.id &&
        bpmnElementId === "reviewOrder",
    ),
  );
  await json(
    await order.complete(actor, task.id, attempt.id, { reviewVote: false }),
  );
  assert.deepEqual((await order.details()).issues, []);
});
