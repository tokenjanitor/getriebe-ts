import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, vi } from "vitest";
import { launchCli } from "../../server-test/support/cli-fixture.ts";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  openParallelOrder,
  setupParallelReviewers,
} from "../../server-test/support/parallel-order.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";

const xml = readFileSync(
  new URL(
    "../examples/order-approval-with-reviews-and-deadline.bpmn",
    import.meta.url,
  ),
  "utf8",
);
const revisedXml = xml.replaceAll("10000", "12000");

type Order = Awaited<ReturnType<typeof openParallelOrder>>;
type Details = Awaited<ReturnType<Order["details"]>>;

function assertReviews(detail: Details, kinds: readonly string[]) {
  const members = detail.userTasks.map(({ multiInstance, bpmnElementId }) => {
    assert.equal(bpmnElementId, "reviewOrder");
    assert.ok(multiInstance);
    return multiInstance;
  });
  assert.deepEqual(
    members.sort((a, b) => a.index - b.index).map(({ item }) => item),
    kinds,
  );
  assert.equal(detail.data.reviewKinds, undefined);
  assert.equal(detail.data.reviewVotes, undefined);
}

async function onlyTask(order: Order, elementId: string) {
  return vi.waitFor(async () => {
    const { userTasks } = await order.details();
    assert.equal(userTasks.length, 1);
    const [task] = userTasks;
    assert.equal(task?.bpmnElementId, elementId);
    return task;
  });
}

async function startOrder(origin: string, modelId: string, amount: string) {
  const requester = await signIn(origin, "requester");
  const { id } = await json<{ id: string }>(
    await requester("POST", `/models/${modelId}/instances`, {
      data: { amount },
    }),
    201,
  );
  return openParallelOrder(origin, id);
}

async function setupReviewers(origin: string) {
  const admin = await setupParallelReviewers(origin);
  await json(
    await admin("POST", "/roles", {
      key: "senior-reviewer",
      name: "Senior reviewer",
    }),
    201,
  );
  return admin;
}

durableStorageSuite("embedded decision rounds", (storage) => {
  test("re-evaluates after revision with the published version and keeps both decisions across restart", async (t) => {
    const database = await storage(t);
    const firstRun = launchCli(t, database, { examples: true });
    const origin = await firstRun.origin();
    const admin = await setupReviewers(origin);
    const version1 = await json<{ modelId: string; versionId: string }>(
      await admin("POST", "/deployments", xml),
      201,
    );
    const initial = await startOrder(origin, version1.modelId, "9500");
    const first = await initial.details();
    assert.equal(first.versionId, version1.versionId);
    assertReviews(first, ["budget", "einkauf"]);
    assert.deepEqual(
      first.decisionHistory?.map(({ ruleId }) => ruleId),
      ["standardReviews"],
    );
    const [firstDecision] = first.decisionHistory ?? [];
    assert.ok(firstDecision);
    const budget = await initial.member("budget");
    const purchasing = await initial.member("einkauf");
    assert.deepEqual(firstDecision.scopePath, budget.scopePath);
    assert.deepEqual(
      firstDecision.scopePath?.map(({ bpmnElementId }) => bpmnElementId),
      ["reviewRound"],
    );
    const budgetReviewer = await initial.reviewer("budget");
    const firstVote = await initial.claim(budgetReviewer, budget.id);
    assert.equal(firstVote.inputs.amount, "9500");
    await json(
      await initial.complete(budgetReviewer, budget.id, firstVote.id, {
        reviewVote: false,
      }),
    );

    const version2 = await json<{ modelId: string; versionId: string }>(
      await admin("POST", "/deployments", revisedXml),
      201,
    );
    assert.equal(version2.modelId, version1.modelId);
    assert.notEqual(version2.versionId, version1.versionId);
    await firstRun.stop();

    const secondRun = launchCli(t, database, { examples: true });
    const secondOrigin = await secondRun.origin();
    const resumed = await openParallelOrder(secondOrigin, initial.id);
    assert.deepEqual((await resumed.details()).decisionHistory, [
      firstDecision,
    ]);
    assert.deepEqual(await resumed.member("einkauf"), purchasing);
    const purchasingReviewer = await resumed.reviewer("einkauf");
    const secondVote = await resumed.claim(purchasingReviewer, purchasing.id);
    assert.equal(secondVote.inputs.amount, "9500");
    await json(
      await resumed.complete(purchasingReviewer, purchasing.id, secondVote.id, {
        reviewVote: true,
      }),
    );

    const revise = await onlyTask(resumed, "reviseOrder");
    assert.equal((await resumed.details()).data.approved, false);
    const revision = await resumed.claim(resumed.requester, revise.id);
    assert.equal(revision.inputs.amount, "9500");
    const reviseOrder = () =>
      resumed.complete(resumed.requester, revise.id, revision.id, {
        amount: "10000",
      });
    await json(await reviseOrder());
    await problem(await reviseOrder(), 409, "task-not-open");
    const second = await resumed.details();
    assert.equal(second.versionId, version1.versionId);
    assert.equal(second.data.amount, "10000");
    assertReviews(second, ["budget", "einkauf", "compliance"]);
    assert.deepEqual(
      second.decisionHistory?.map(({ ruleId }) => ruleId),
      ["standardReviews", "extendedReviews"],
    );
    const secondDecision = second.decisionHistory?.[1];
    assert.ok(secondDecision);
    assert.notEqual(secondDecision.executionId, firstDecision.executionId);
    assert.notDeepEqual(secondDecision.scopePath, firstDecision.scopePath);
    assert.ok(
      second.userTasks.every(
        ({ id, scopePath, multiInstance }) =>
          id !== budget.id &&
          id !== purchasing.id &&
          multiInstance?.roundId !== budget.multiInstance.roundId &&
          scopePath?.[0]?.id === secondDecision.scopePath?.[0]?.id,
      ),
    );
    const newlyStarted = await startOrder(
      secondOrigin,
      version2.modelId,
      "10000",
    );
    const newDetail = await newlyStarted.details();
    assert.equal(newDetail.versionId, version2.versionId);
    assertReviews(newDetail, ["budget", "einkauf"]);
    assert.deepEqual(
      newDetail.decisionHistory?.map(({ ruleId }) => ruleId),
      ["standardReviews"],
    );
    await secondRun.stop();

    const finalRun = launchCli(t, database, { examples: true });
    const finalOrigin = await finalRun.origin();
    const final = await openParallelOrder(finalOrigin, initial.id);
    const recovered = await final.details();
    assert.equal(recovered.versionId, version1.versionId);
    assert.deepEqual(recovered.userTasks, second.userTasks);
    assert.deepEqual(recovered.decisionHistory, [
      firstDecision,
      secondDecision,
    ]);
    for (const kind of ["budget", "einkauf", "compliance"] as const) {
      const task = await final.member(kind);
      const actor = await final.reviewer(kind);
      const attempt = await final.claim(actor, task.id);
      assert.equal(attempt.inputs.amount, "10000");
      await json(
        await final.complete(actor, task.id, attempt.id, { reviewVote: true }),
      );
    }
    const confirm = await onlyTask(final, "confirmOrder");
    assert.ok(confirm.dueAt);
    assert.equal((await final.details()).data.approved, true);
    const confirmer = await signIn(finalOrigin, "reviewer");
    const confirmation = await final.claim(confirmer, confirm.id);
    await json(
      await final.complete(confirmer, confirm.id, confirmation.id, {}),
    );
    const done = await final.details();
    assert.equal(done.status, "completed");
    assert.deepEqual(done.decisionHistory, [firstDecision, secondDecision]);
    assert.deepEqual(done.userTasks, []);
  });

  for (const output of ["[]", '["budget", "budget"]', '["unknown"]']) {
    test(`rejects start without creating any review tasks for ${output}`, async (t) => {
      const running = launchCli(t, await storage(t), { examples: true });
      const origin = await running.origin();
      const admin = await setupReviewers(origin);
      const { modelId } = await json<{ modelId: string }>(
        await admin(
          "POST",
          "/deployments",
          xml.replace('["budget", "einkauf"]', output),
        ),
        201,
      );
      const requester = await signIn(origin, "requester");
      await problem(
        await requester("POST", `/models/${modelId}/instances`, {
          data: { amount: "9500" },
        }),
        422,
        "invalid-data",
      );
      const instances = await json<{ items: unknown[] }>(
        await admin("GET", `/instances?modelId=${modelId}`),
      );
      assert.deepEqual(instances.items, []);
      for (const kind of ["budget", "einkauf", "compliance"] as const) {
        const reviewer = await signIn(origin, kind);
        const worklist = await json<{ items: unknown[] }>(
          await reviewer("GET", "/worklist"),
        );
        assert.deepEqual(worklist.items, []);
      }
    });
  }
});
