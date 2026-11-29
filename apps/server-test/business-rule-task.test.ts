import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { startCli } from "./support/cli-fixture.ts";
import { json, problem, signIn } from "./support/http-client.ts";
import { sqliteStorage } from "./support/storage-fixture.ts";

const xml = readFileSync(
  new URL(
    "../../packages/bpmn/fixtures/business-rule-task.bpmn",
    import.meta.url,
  ),
  "utf8",
);

interface Instance {
  readonly versionId: string;
  readonly status: string;
  readonly data: { readonly reviewKinds?: readonly string[] };
  readonly decisionHistory?: readonly {
    readonly executionId: string;
    readonly bpmnElementId: string;
    readonly decisionTableId: string;
    readonly ruleId: string;
  }[];
  readonly issues: readonly {
    readonly type: string;
    readonly bpmnElementId?: string;
  }[];
  readonly userTasks: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
  }[];
}

test("the Effect server publishes and executes the embedded table, then stores the result and decision once", async (t) => {
  const origin = await startCli(t, await sqliteStorage(t));
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const { features } = await json<{
    features: { id: string; status: string }[];
  }>(await admin("GET", "/capabilities"));
  assert.equal(
    features.find(({ id }) => id === "business-rule-task")?.status,
    "supported",
  );

  const { modelId, versionId } = await json<{
    modelId: string;
    versionId: string;
  }>(await admin("POST", "/deployments", xml), 201);
  const published = await admin("GET", `/model-versions/${versionId}/bpmn`);
  assert.equal(published.status, 200);
  assert.equal(await published.text(), xml);

  const start = (data: object) =>
    requester("POST", `/models/${modelId}/instances`, { versionId, data });
  const details = (id: string) =>
    requester("GET", `/instances/${id}`).then((response) =>
      json<Instance>(response),
    );
  for (const [amount, ruleId, reviewKinds] of [
    ["9999.99", "standardReviews", ["budget", "einkauf"]],
    [
      "9999.999999999999999999999999999999",
      "standardReviews",
      ["budget", "einkauf"],
    ],
    ["10000", "extendedReviews", ["budget", "einkauf", "compliance"]],
    ["10000.01", "extendedReviews", ["budget", "einkauf", "compliance"]],
  ] as const) {
    const { id } = await json<{ id: string }>(await start({ amount }), 201);
    const instance = await details(id);
    assert.equal(instance.versionId, versionId);
    assert.deepEqual(instance.data.reviewKinds, reviewKinds);
    assert.deepEqual(instance.issues, []);
    const [decision] = instance.decisionHistory ?? [];
    assert.ok(decision?.executionId);
    assert.deepEqual(
      [decision.bpmnElementId, decision.decisionTableId, decision.ruleId],
      ["determineReviews", "requiredReviewsTable", ruleId],
    );
    assert.equal(instance.decisionHistory?.length, 1);
    assert.deepEqual(
      instance.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      ["readReviews"],
    );
    const [task] = instance.userTasks;
    assert.ok(task);
    const path = `/tasks/${task.id}`;
    await json(await requester("POST", `${path}/claim`));
    const { currentAttempt } = await json<{
      currentAttempt: { id: string; inputs: object };
    }>(await requester("GET", path));
    assert.deepEqual(currentAttempt.inputs, { reviewKinds });
    const payload = { attemptId: currentAttempt.id, result: {} };
    await json(await requester("POST", `${path}/complete`, payload));
    await problem(
      await requester("POST", `${path}/complete`, payload),
      409,
      "task-not-open",
    );
    const done = await details(id);
    assert.equal(done.status, "completed");
    assert.deepEqual(done.data.reviewKinds, reviewKinds);
    assert.deepEqual(done.decisionHistory, [decision]);
    assert.deepEqual(done.userTasks, []);
  }
  const { id } = await json<{ id: string }>(await start({}), 201);
  const invalid = await details(id);
  assert.equal(invalid.status, "active");
  assert.deepEqual(invalid.data, {});
  assert.equal(invalid.decisionHistory, undefined);
  assert.deepEqual(invalid.userTasks, []);
  assert.deepEqual(
    invalid.issues.map(({ type, bpmnElementId }) => [
      type.split("/").at(-1),
      bpmnElementId,
    ]),
    [["invalid-decision-input", "determineReviews"]],
  );
  await problem(await start({ amount: true }), 422, "invalid-data");
});
