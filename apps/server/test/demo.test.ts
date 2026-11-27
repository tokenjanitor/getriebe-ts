import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "vitest";
import { createServer } from "../src/index.ts";
import { launchCli } from "../test-support/cli-fixture.ts";
import {
  type HttpClient as Client,
  json,
  signIn,
} from "../test-support/http-client.ts";
import { durableStorageSuite, listen } from "../test-support/server-fixture.ts";

type DemoModel = {
  id: string;
  bpmnIdentity: { processId: string };
  defaultVersionId: string;
};
type Instance = {
  id: string;
  versionId: string;
  status: string;
  data: Record<string, unknown>;
};
type Task = {
  id: string;
  bpmnElementId: string;
  currentAttempt: { id: string; inputs: Record<string, string | boolean> };
};

async function model(client: Client, processId: string): Promise<DemoModel> {
  const { items } = await json<{ items: DemoModel[] }>(
    await client("GET", "/models"),
  );
  const entry = items.find(
    ({ bpmnIdentity }) => bpmnIdentity.processId === processId,
  );
  assert.ok(entry, `Missing example ${processId}`);
  return entry;
}

async function startOrder(
  client: Client,
  entry: DemoModel,
  amount: string,
  requesterId?: string,
): Promise<Instance> {
  const started = await client("POST", `/models/${entry.id}/instances`, {
    versionId: entry.defaultVersionId,
    data: { amount, ...(requesterId === undefined ? {} : { requesterId }) },
  });
  return json<Instance>(started, 201);
}

async function openTask(
  client: Client,
  instanceId: string,
  elementId: string,
): Promise<Task> {
  const { items } = await json<{ items: Task[] }>(
    await client("GET", `/worklist?instanceId=${instanceId}`),
  );
  const item = items.find(({ bpmnElementId }) => bpmnElementId === elementId);
  assert.ok(item, `No task ${elementId} for ${instanceId}`);
  return json<Task>(await client("GET", `/tasks/${item.id}`));
}

async function claim(client: Client, task: Task): Promise<void> {
  await json(await client("POST", `/tasks/${task.id}/claim`));
}

async function complete(
  client: Client,
  task: Task,
  result: object,
): Promise<void> {
  await json(
    await client("POST", `/tasks/${task.id}/complete`, {
      attemptId: task.currentAttempt.id,
      result,
    }),
  );
}

test("demo bootstraps once and a claimed order survives restart, revision, and approval", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "getriebe-order-"));
  const options = {
    examples: true,
    storage: { kind: "sqlite", path: join(directory, "orders.db") },
  } as const;
  let app: Awaited<ReturnType<typeof createServer>> | undefined;
  t.onTestFinished(async () => {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });
  app = await createServer(options);
  let address = await app.listen({ host: "127.0.0.1", port: 0 });
  let requester = await signIn(address, "requester");
  let reviewer = await signIn(address, "reviewer");
  const { user } = await json<{ user: { id: string } }>(
    await requester("GET", "/profile"),
  );
  const version = await model(requester, "orderApproval");
  const first = await startOrder(requester, version, "125.5", user.id);
  assert.equal(first.versionId, version.defaultVersionId);
  const firstReview = await openTask(reviewer, first.id, "reviewOrder");
  assert.deepEqual(firstReview.currentAttempt.inputs, { amount: "125.5" });
  await claim(reviewer, firstReview);

  await app.close();
  app = await createServer(options);
  address = await app.listen({ host: "127.0.0.1", port: 0 });
  requester = await signIn(address, "requester");
  reviewer = await signIn(address, "reviewer");
  assert.deepEqual(await model(requester, "orderApproval"), version);
  const versions = await json<{ items: { versionNumber: number }[] }>(
    await requester("GET", `/models/${version.id}/versions`),
  );
  assert.deepEqual(
    versions.items.map(({ versionNumber }) => versionNumber),
    [1],
  );
  const resumed = await openTask(reviewer, first.id, "reviewOrder");
  assert.equal(resumed.id, firstReview.id);
  assert.deepEqual(resumed.currentAttempt, firstReview.currentAttempt);
  await complete(reviewer, resumed, { approved: false });

  const revise = await openTask(requester, first.id, "reviseOrder");
  await complete(requester, revise, { amount: "140.75", withdraw: false });
  const again = await openTask(reviewer, first.id, "reviewOrder");
  assert.notEqual(again.id, resumed.id);
  assert.deepEqual(again.currentAttempt.inputs, { amount: "140.75" });
  await claim(reviewer, again);
  await complete(reviewer, again, { approved: true });
  const ordered = await json<Instance>(
    await requester("GET", `/instances/${first.id}`),
  );
  assert.equal(ordered.status, "completed");
  assert.deepEqual(ordered.data, {
    amount: "140.75",
    approved: true,
    withdraw: false,
    requesterId: user.id,
  });

  const second = await startOrder(requester, version, "11", user.id);
  const rejection = await openTask(reviewer, second.id, "reviewOrder");
  await claim(reviewer, rejection);
  await complete(reviewer, rejection, { approved: false });
  const withdrawal = await openTask(requester, second.id, "reviseOrder");
  await complete(requester, withdrawal, { amount: "11", withdraw: true });
  const withdrawn = await json<Instance>(
    await requester("GET", `/instances/${second.id}`),
  );
  assert.equal(withdrawn.status, "completed");
  assert.deepEqual(withdrawn.data, {
    amount: "11",
    approved: false,
    withdraw: true,
    requesterId: user.id,
  });

  const { items: history } = await json<{
    items: { event: string; sequence: number }[];
  }>(await requester("GET", `/tasks/${resumed.id}/history`));
  assert.deepEqual(
    history.map(({ event, sequence }) => [event, sequence]),
    [
      ["created", 1],
      ["claimed", 2],
      ["completed", 3],
    ],
  );
});

durableStorageSuite("Executable demo", (storage) => {
  test("SIGTERM and CLI restart preserve a claimed order and its audit trail", async (t) => {
    const settings = await storage(t);
    const first = await launchCli(t, settings);
    const firstOrigin = await first.origin();
    const requester = await signIn(firstOrigin, "requester");
    const reviewer = await signIn(firstOrigin, "reviewer");
    const { user } = await json<{ user: { id: string } }>(
      await requester("GET", "/profile"),
    );
    const version = await model(requester, "orderApproval");
    const order = await startOrder(requester, version, "42.5", user.id);
    const offered = await openTask(reviewer, order.id, "reviewOrder");
    await claim(reviewer, offered);
    await first.stop();

    const second = await launchCli(t, settings);
    const secondOrigin = await second.origin();
    const currentRequester = await signIn(secondOrigin, "requester");
    const currentReviewer = await signIn(secondOrigin, "reviewer");
    assert.deepEqual(await model(currentRequester, "orderApproval"), version);
    const resumed = await openTask(currentReviewer, order.id, "reviewOrder");
    assert.equal(resumed.id, offered.id);
    assert.deepEqual(resumed.currentAttempt, offered.currentAttempt);
    await complete(currentReviewer, resumed, { approved: true });
    const completed = await json<Instance>(
      await currentRequester("GET", `/instances/${order.id}`),
    );
    assert.equal(completed.status, "completed");
    assert.equal(completed.versionId, order.versionId);
    assert.equal(completed.data.approved, true);
    const { items } = await json<{ items: { event: string }[] }>(
      await currentRequester("GET", `/tasks/${resumed.id}/history`),
    );
    assert.deepEqual(
      items.map(({ event }) => event),
      ["created", "claimed", "completed"],
    );
    await second.stop();
  });

  test("AND sample waits for both a service result and human document review", async (t) => {
    const { origin: address } = await listen(t, {
      examples: true,
      storage: await storage(t),
    });
    const requester = await signIn(address, "requester");
    const reviewer = await signIn(address, "reviewer");
    const entry = await model(requester, "parallelReview");
    const started = await startOrder(requester, entry, "400.125");
    const documents = await openTask(reviewer, started.id, "checkDocuments");
    let details: Instance | undefined;
    for (let i = 0; i < 50; i++) {
      details = await json<Instance>(
        await requester("GET", `/instances/${started.id}`),
      );
      if (details.data.eligible === true) break;
      await delay(20);
    }
    assert.equal(details?.status, "active");
    assert.equal(details.data.eligible, true);
    await claim(reviewer, documents);
    await complete(reviewer, documents, {});
    const result = await json<Instance>(
      await requester("GET", `/instances/${started.id}`),
    );
    assert.equal(result.status, "completed");
    assert.equal(result.data.eligible, true);
    const detail = await json<{
      serviceTasks: { id: string; attempts: { id: string }[] }[];
    }>(await requester("GET", `/instances/${started.id}`));
    const [execution] = detail.serviceTasks;
    const attempt = execution?.attempts[0];
    assert.ok(execution && attempt);
    const service = await json<{ state: string; result: unknown }>(
      await requester(
        "GET",
        `/service-tasks/${execution.id}/attempts/${attempt.id}`,
      ),
    );
    assert.deepEqual(
      [service.state, service.result],
      ["completed", { eligible: true }],
    );
    const { items } = await json<{ items: { event: string }[] }>(
      await requester("GET", `/tasks/${documents.id}/history`),
    );
    assert.deepEqual(
      items.map(({ event }) => event),
      ["created", "claimed", "completed"],
    );
  });
});
