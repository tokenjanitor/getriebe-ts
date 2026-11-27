import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { createServer } from "../src/index.ts";
import {
  orderApprovalXml,
  signedClient,
} from "../test-support/worklist-client.ts";

type Client = Awaited<ReturnType<typeof signedClient>>;
type Person = { readonly id: string; readonly displayName: string };
interface HistoryEvent {
  readonly sequence: number;
  readonly event: string;
  readonly origin: "system" | "user";
  readonly at: string;
  readonly actor?: Person;
  readonly causedBy?: Person;
  readonly reason?: string;
  readonly attemptId?: string;
  readonly result?: Readonly<Record<string, string | boolean>>;
}
interface HistoryPage {
  readonly items: readonly HistoryEvent[];
  readonly nextCursor?: string;
}
interface WorkItem {
  readonly id: string;
  readonly instanceId: string;
  readonly role: { readonly key: string; readonly name: string };
  readonly createdAt: string;
  readonly assignee?: Person;
}
interface TaskDetail extends WorkItem {
  readonly currentAttempt: { readonly id: string };
}
interface InstanceLink {
  readonly id: string;
  readonly createdAt: string;
}

async function deploy(admin: Client) {
  const response = await admin("POST", "/deployments", orderApprovalXml);
  assert.equal(response.statusCode, 201, response.payload);
  return response.json<{ modelId: string; versionId: string }>();
}

async function start(requester: Client, modelId: string) {
  const response = await requester("POST", `/models/${modelId}/instances`, {
    data: { amount: "20" },
  });
  assert.equal(response.statusCode, 201, response.payload);
  return response.json<InstanceLink>();
}

async function profile(client: Client): Promise<Person> {
  const response = await client("GET", "/profile");
  assert.equal(response.statusCode, 200, response.payload);
  const { id, displayName } = response.json<{ user: Person }>().user;
  return { id, displayName };
}

async function createAccount(
  admin: Client,
  username: string,
  displayName: string,
  roles: readonly string[],
) {
  const response = await admin("POST", "/users", {
    username,
    displayName,
    password: username,
    roles,
  });
  assert.equal(response.statusCode, 201, response.payload);
  return response.json<Person>();
}

async function acts(
  client: Client,
  method: "POST" | "PATCH" | "PUT",
  path: string,
  body?: object,
) {
  const response = await client(method, path, body);
  assert.equal(response.statusCode, 200, response.payload);
  return response;
}

test("task history keeps original actor, administrative cause, result and historical role names", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const adminBefore = await profile(admin);
  const reviewerBefore = await profile(reviewer);
  const { modelId, versionId } = await deploy(admin);

  await acts(admin, "PATCH", "/roles/reviewer", {
    name: "Review at activation",
  });
  const { id: instanceId } = await start(requester, modelId);
  const tasks = (
    await reviewer("GET", `/worklist?instanceId=${instanceId}`)
  ).json<{ items: WorkItem[] }>().items;
  const task = tasks[0];
  assert.ok(task);
  const taskPath = `/tasks/${task.id}`;
  const historyPath = `${taskPath}/history`;
  const claimed = await acts(reviewer, "POST", `${taskPath}/claim`);
  assert.deepEqual(claimed.json<TaskDetail>().assignee, reviewerBefore);

  await acts(admin, "PATCH", `/users/${reviewerBefore.id}`, {
    displayName: "Renamed reviewer",
  });
  await acts(admin, "PATCH", "/roles/reviewer", {
    name: "Current review name",
  });
  await acts(admin, "PATCH", `/users/${adminBefore.id}`, {
    displayName: "Release operator",
  });
  await acts(admin, "PATCH", `/users/${reviewerBefore.id}`, { active: false });
  assert.equal((await reviewer("GET", historyPath)).statusCode, 401);
  await acts(admin, "PATCH", `/users/${adminBefore.id}`, {
    displayName: "Later operator",
  });

  const finalSigner = await createAccount(admin, "signer", "Final signer", [
    "reviewer",
  ]);
  const signer = await signedClient(app, "signer");
  const signedClaim = await acts(signer, "POST", `${taskPath}/claim`);
  const attemptId = signedClaim.json<TaskDetail>().currentAttempt.id;
  await acts(signer, "POST", `${taskPath}/complete`, {
    attemptId,
    result: { approved: true },
  });
  await acts(admin, "PATCH", `/users/${finalSigner.id}`, {
    displayName: "Later signer",
  });
  await acts(admin, "PUT", `/users/${finalSigner.id}/roles`, { roles: [] });
  await acts(admin, "PUT", `/users/${reviewerBefore.id}/roles`, { roles: [] });
  await acts(admin, "PATCH", `/users/${reviewerBefore.id}`, { active: true });
  const formerReviewer = await signedClient(app, "reviewer");

  const unauthorized = await createAccount(admin, "observer", "Other user", []);
  const observer = await signedClient(app, "observer");
  assert.ok(unauthorized.id);
  assert.equal((await observer("GET", historyPath)).statusCode, 404);
  assert.equal(
    (await observer("GET", `${taskPath}/attempts/${attemptId}`)).statusCode,
    404,
  );
  const originalModel = (
    await admin("GET", `/model-versions/${versionId}`)
  ).json<{
    roleBindings: readonly { roleKey: string; roleName: string }[];
  }>();
  assert.equal(originalModel.roleBindings[0]?.roleName, "Reviewer");
  assert.equal(originalModel.roleBindings[0]?.roleKey, "reviewer");
  const originalTask = (await requester("GET", taskPath)).json<TaskDetail>();
  assert.deepEqual(originalTask.role, {
    key: "reviewer",
    name: "Review at activation",
  });

  const response = await formerReviewer("GET", `${historyPath}?limit=2`);
  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(response.headers["cache-control"], "no-store");
  const page = response.json<HistoryPage>();
  assert.ok(page.nextCursor);
  assert.deepEqual(
    page.items.map(({ sequence, event }) => [sequence, event]),
    [
      [1, "created"],
      [2, "claimed"],
    ],
  );
  assert.equal(page.items[0]?.origin, "system");
  assert.deepEqual(page.items[1]?.actor, reviewerBefore);
  const second = await requester(
    "GET",
    `${historyPath}?limit=2&cursor=${page.nextCursor}`,
  );
  const page2 = second.json<HistoryPage>();
  assert.ok(page2.nextCursor);
  assert.deepEqual(
    page2.items.map(({ sequence, event }) => [sequence, event]),
    [
      [3, "released"],
      [4, "claimed"],
    ],
  );
  const automatic = page2.items[0];
  assert.equal(automatic?.origin, "system");
  assert.equal(automatic?.reason, "user_deactivated");
  assert.deepEqual(automatic?.causedBy, {
    id: adminBefore.id,
    displayName: "Release operator",
  });
  assert.equal(automatic?.actor, undefined);

  const last = (
    await admin("GET", `${historyPath}?cursor=${page2.nextCursor}`)
  ).json<HistoryPage>();
  assert.equal(last.nextCursor, undefined);
  assert.deepEqual(
    last.items.map(({ sequence, event }) => [sequence, event]),
    [[5, "completed"]],
  );
  assert.deepEqual(last.items[0]?.actor, {
    id: finalSigner.id,
    displayName: "Final signer",
  });
  assert.equal(last.items[0]?.attemptId, attemptId);
  assert.deepEqual(last.items[0]?.result, { approved: true });
  assert.ok(
    [...page.items, ...page2.items, ...last.items].every(({ at }) =>
      Number.isFinite(Date.parse(at)),
    ),
  );
  const accepted = (
    await formerReviewer("GET", `${taskPath}/attempts/${attemptId}`)
  ).json<{ result: object; inputs: object }>();
  assert.deepEqual(accepted, {
    ...accepted,
    result: { approved: true },
    inputs: { amountToReview: "20" },
  });

  assert.equal(
    (await admin("DELETE", `/users/${reviewerBefore.id}`)).statusCode,
    409,
  );
  assert.equal((await admin("DELETE", "/roles/reviewer")).statusCode, 409);
});

async function allPages<T>(client: Client, path: string): Promise<T[]> {
  const results: T[] = [];
  let next: string | undefined;
  for (let fetched = 0; fetched < 4; fetched += 1) {
    const response = await client(
      "GET",
      `${path}&limit=1${next === undefined ? "" : `&cursor=${next}`}`,
    );
    assert.equal(response.statusCode, 200, response.payload);
    const page = response.json<{
      readonly items: readonly T[];
      readonly nextCursor?: string;
    }>();
    assert.equal(page.items.length, 1);
    results.push(...page.items);
    next = page.nextCursor;
    if (next === undefined) return results;
  }
  assert.fail("The cursor did not advance to the end of the list");
}

test("instance and worklist cursors follow creation time and a stable ID at ties", async (t) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const { modelId } = await deploy(admin);
  const first = await start(requester, modelId);
  vi.setSystemTime(Date.now() + 1000);
  const laterA = await start(requester, modelId);
  const laterB = await start(requester, modelId);

  const instancePath = `/instances?modelId=${modelId}&status=active`;
  const instancePages = await allPages<InstanceLink>(requester, instancePath);
  assert.deepEqual(
    instancePages.map(({ id }) => id),
    [...[laterA.id, laterB.id].sort().reverse(), first.id],
  );
  const instanceCursor = (
    await requester("GET", `${instancePath}&limit=1`)
  ).json<{ nextCursor: string }>().nextCursor;
  assert.equal(
    (
      await requester(
        "GET",
        `/instances?modelId=${modelId}&cursor=${instanceCursor}`,
      )
    ).statusCode,
    400,
  );

  const worklist = "/worklist?roleKey=reviewer";
  const worklistPages = await allPages<WorkItem>(reviewer, worklist);
  assert.equal(worklistPages[0]?.instanceId, first.id);
  const laterTasks = worklistPages.slice(1);
  assert.deepEqual(
    laterTasks.map(({ instanceId }) => instanceId).sort(),
    [laterA.id, laterB.id].sort(),
  );
  const laterTaskIds = laterTasks.map(({ id }) => id);
  assert.deepEqual(laterTaskIds, [...laterTaskIds].sort());
  const taskCursor = (await reviewer("GET", `${worklist}&limit=1`)).json<{
    nextCursor: string;
  }>().nextCursor;
  assert.equal(
    (
      await reviewer(
        "GET",
        `${worklist}&instanceId=${first.id}&cursor=${taskCursor}`,
      )
    ).statusCode,
    400,
  );
});
