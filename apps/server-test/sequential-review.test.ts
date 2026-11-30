import assert from "node:assert/strict";
import { test } from "vitest";
import { startCli } from "./support/cli-fixture.ts";
import { json, problem, signIn } from "./support/http-client.ts";
import {
  newParallelOrder,
  openReviewOrder,
  parallelReviewXml,
} from "./support/parallel-order.ts";
import {
  orderData,
  sequentialReviewXml,
  setupPurchasingReviewers,
} from "./support/sequential-order.ts";
import { sqliteStorage } from "./support/storage-fixture.ts";

test("opens and completes two positions through the HTTP worklist", async (t) => {
  const origin = await startCli(t, await sqliteStorage(t));
  const unaffiliatedAdmin = await signIn(origin, "admin");
  const rejected = await json<{
    validation: { diagnostics: { code: string; elementId?: string }[] };
  }>(await unaffiliatedAdmin("POST", "/deployments", sequentialReviewXml), 422);
  assert.ok(
    rejected.validation.diagnostics.some(
      ({ code, elementId }) =>
        code === "unknown-model-role" && elementId === "reviewPosition",
    ),
  );
  const admin = await setupPurchasingReviewers(origin);
  const requester = await signIn(origin, "requester");
  const { modelId } = await json<{ modelId: string }>(
    await admin("POST", "/deployments", sequentialReviewXml),
    201,
  );
  const startPath = `/models/${modelId}/instances`;
  for (const [fields, diagnostic] of [
    [{}, /nonempty string list/],
    [{ orderPositions: [] }, /nonempty string list/],
    [{ orderPositions: ["Pos-10", "Pos-10"] }, /Duplicate/],
    [{ orderPositions: ["Pos-10", false] }, /Start data/],
  ] as const) {
    const invalid = await json<{ title: string }>(
      await requester("POST", startPath, { data: { ...orderData, ...fields } }),
      422,
    );
    assert.match(invalid.title, diagnostic);
  }
  const firstReviewer = await signIn(origin, "purchasing-1");
  const secondReviewer = await signIn(origin, "purchasing-2");
  assert.deepEqual(
    (await json<{ items: unknown[] }>(await firstReviewer("GET", "/worklist")))
      .items,
    [],
  );
  const { id } = await json<{ id: string }>(
    await requester("POST", startPath, {
      data: { ...orderData, orderPositions: ["Pos-10", "Pos-20"] },
    }),
    201,
  );
  const order = await openReviewOrder(origin, id);
  const worklist = `/worklist?instanceId=${id}`;
  const currentTask = async (
    actor: typeof requester,
    item: string,
    index: number,
  ) => {
    const detail = await order.details();
    const [current] = detail.userTasks;
    assert.equal(detail.userTasks.length, 1);
    assert.ok(current?.multiInstance);
    assert.equal(current.multiInstance.index, index);
    assert.equal(current.multiInstance.item, item);
    assert.equal(current.role.key, "purchasing-reviewer");
    assert.equal(detail.data.reviewVotes, undefined);
    const { items } = await json<{ items: { id: string }[] }>(
      await actor("GET", worklist),
    );
    assert.deepEqual(
      items.map(({ id }) => id),
      [current.id],
    );
    const attempt = await order.claim(actor, current.id);
    assert.deepEqual(attempt.inputs, {
      ...orderData,
      amount: "125.5",
      position: item,
    });
    return { id: current.id, attempt, roundId: current.multiInstance.roundId };
  };
  assert.deepEqual(
    (await json<{ items: unknown[] }>(await requester("GET", worklist))).items,
    [],
  );
  const first = await currentTask(firstReviewer, "Pos-10", 0);
  await json(
    await order.complete(firstReviewer, first.id, first.attempt.id, {
      reviewVote: false,
    }),
  );
  const second = await currentTask(secondReviewer, "Pos-20", 1);
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.attempt.id, first.attempt.id);
  assert.equal(second.roundId, first.roundId);
  await json(
    await order.complete(secondReviewer, second.id, second.attempt.id, {
      reviewVote: true,
    }),
  );
  await problem(
    await order.complete(secondReviewer, second.id, second.attempt.id, {
      reviewVote: true,
    }),
    409,
    "task-not-open",
  );
  const final = await order.details();
  assert.deepEqual(final.data.reviewVotes, [false, true]);
  assert.deepEqual(
    final.userTasks.map(({ bpmnElementId }) => bpmnElementId),
    ["reviseOrder"],
  );
  assert.deepEqual((await order.attempt(first.id, first.attempt.id)).result, {
    reviewVote: false,
  });
});

test("parallel mode accepts a fixed role and sequential mode accepts a lookup", async (t) => {
  const origin = await startCli(t, await sqliteStorage(t), { examples: false });
  const sequentialLookup = parallelReviewXml.replace(
    'isSequential="false"',
    'isSequential="true"',
  );
  const lookupOrder = await newParallelOrder(
    origin,
    ["budget", "einkauf"],
    sequentialLookup,
  );
  const budget = await lookupOrder.reviewer("budget");
  const purchasing = await lookupOrder.reviewer("einkauf");
  assert.equal((await lookupOrder.details()).userTasks.length, 1);
  const first = await lookupOrder.member("budget");
  const attempt = await lookupOrder.claim(budget, first.id);
  await json(
    await lookupOrder.complete(budget, first.id, attempt.id, {
      reviewVote: true,
    }),
  );
  assert.equal((await lookupOrder.details()).userTasks.length, 1);
  const second = await lookupOrder.member("einkauf");
  const next = await lookupOrder.claim(purchasing, second.id);
  await json(
    await lookupOrder.complete(purchasing, second.id, next.id, {
      reviewVote: true,
    }),
  );
  assert.deepEqual((await lookupOrder.details()).data.reviewVotes, [
    true,
    true,
  ]);

  const parallelFixed = sequentialReviewXml.replace(
    'isSequential="true"',
    'isSequential="false"',
  );
  const { modelId } = await json<{ modelId: string }>(
    await lookupOrder.admin("POST", "/deployments", parallelFixed),
    201,
  );
  const { id } = await json<{ id: string }>(
    await lookupOrder.requester("POST", `/models/${modelId}/instances`, {
      data: { ...orderData, orderPositions: ["Pos-10", "Pos-20"] },
    }),
    201,
  );
  const fixedOrder = await openReviewOrder(origin, id);
  const members = (await fixedOrder.details()).userTasks;
  assert.deepEqual(
    members.map(({ multiInstance }) => multiInstance?.item).sort(),
    ["Pos-10", "Pos-20"],
  );
  assert.ok(members.every(({ role }) => role.key === "purchasing-reviewer"));
});
