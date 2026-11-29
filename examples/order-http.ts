import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const origin = new URL(
  process.env.GETRIEBE_EXAMPLE_URL ?? "http://127.0.0.1:3000",
);
const source = await readFile(
  new URL("../apps/server/examples/order-approval.bpmn", import.meta.url),
  "utf8",
);

function cookie(response: Response): string {
  const value = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(value, "Expected a session cookie.");
  return value;
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(new URL(`/api/v1${path}`, origin), {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
    ...init,
  });
  assert.ok(
    response.ok,
    `${path}: ${response.status} ${await response.clone().text()}`,
  );
  return response;
}

async function signIn(username: string) {
  const csrf = await request("/session/csrf");
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const session = await request("/login", {
    method: "POST",
    headers: {
      cookie: cookie(csrf),
      origin: origin.origin,
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
    },
    body: JSON.stringify({ username, password: username }),
  });
  const authenticated = cookie(session);

  return {
    async read<T>(path: string): Promise<T> {
      return (await (
        await request(path, { headers: { cookie: authenticated } })
      ).json()) as T;
    },
    async post<T>(
      path: string,
      body?: string,
      type = "application/json",
    ): Promise<T> {
      const response = await request("/session/csrf", {
        headers: { cookie: authenticated },
      });
      const token = (await response.json()) as { csrfToken: string };
      const result = await request(path, {
        method: "POST",
        headers: {
          cookie: authenticated,
          origin: origin.origin,
          "x-csrf-token": token.csrfToken,
          ...(body !== undefined ? { "content-type": type } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
      return (await result.json()) as T;
    },
  };
}

const admin = await signIn("admin");
const { modelId, versionId } = await admin.post<{
  modelId: string;
  versionId: string;
}>("/deployments", source, "application/xml");
const requester = await signIn("requester");
const { id } = await requester.post<{ id: string }>(
  `/models/${modelId}/instances`,
  JSON.stringify({ versionId, data: { amount: "125.50" } }),
);
console.log("Submitted order", id);

const reviewer = await signIn("reviewer");
const {
  items: [task],
} = await reviewer.read<{ items: { id: string }[] }>(
  `/worklist?instanceId=${id}`,
);
assert.ok(task, "Expected the review task.");
await reviewer.post(`/tasks/${task.id}/claim`);
const { currentAttempt } = await reviewer.read<{
  currentAttempt: { id: string };
}>(`/tasks/${task.id}`);
await reviewer.post(
  `/tasks/${task.id}/complete`,
  JSON.stringify({
    attemptId: currentAttempt.id,
    result: { approved: true },
  }),
);
const completed = await requester.read<{
  status: string;
  data: { approved: boolean };
}>(`/instances/${id}`);
assert.equal(completed.status, "completed");
assert.equal(completed.data.approved, true);
console.log("Order approved");
