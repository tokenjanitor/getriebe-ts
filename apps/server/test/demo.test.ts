import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "vitest";
import { createServer } from "../src/index.ts";
import { csrf, sessionHeaders } from "../test-support/session-client.ts";

type Method = "GET" | "POST";
type Client = (
  method: Method,
  path: string,
  payload?: object,
) => Promise<Response>;

async function signIn(origin: string, username: string): Promise<Client> {
  const initial = await csrf(origin);
  const signedIn = await fetch(`${origin}/api/v1/login`, {
    method: "POST",
    headers: { ...sessionHeaders(initial), "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: username }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.get("Set-Cookie")?.split(";")[0];
  assert.ok(cookie);
  const session = await csrf(origin, cookie);
  return (method, path, payload) =>
    fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        ...sessionHeaders(session),
        ...(payload === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(5_000),
    });
}

async function json<T>(response: Response, status = 200): Promise<T> {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return JSON.parse(body) as T;
}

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

test("AND sample waits for both a service result and human document review", async (t) => {
  const app = await createServer({
    examples: true,
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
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
});
