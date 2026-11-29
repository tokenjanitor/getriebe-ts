import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { createGetriebeClient, GetriebeError } from "./index.js";

const sample = {
  id: "task/1",
  instanceId: "instance",
  modelId: "model",
  versionId: "version",
  bpmnElementId: "review",
  state: "open",
  createdAt: "2026-01-01T00:00:00Z",
  actions: ["claim"],
};

test("uses session-bound CSRF tokens and encodes task IDs", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ csrfToken: "anonymous" }))
    .mockResolvedValueOnce(
      Response.json({
        user: { id: "u", username: "reviewer", displayName: "Reviewer" },
        roles: [],
        permissions: [],
      }),
    )
    .mockResolvedValueOnce(Response.json({ csrfToken: "authenticated" }))
    .mockResolvedValueOnce(Response.json(sample));
  const client = createGetriebeClient({ fetch: send });
  await client.login("reviewer", "secret");
  await client.claim("task/1");
  assert.equal(send.mock.calls[1]?.[0], "/api/v1/login");
  assert.equal(
    new Headers(send.mock.calls[1]?.[1]?.headers).get("X-CSRF-Token"),
    "anonymous",
  );
  assert.equal(
    new Headers(send.mock.calls[3]?.[1]?.headers).get("X-CSRF-Token"),
    "authenticated",
  );
  assert.equal(send.mock.calls[3]?.[0], "/api/v1/tasks/task%2F1/claim");
  assert.equal(send.mock.calls[3]?.[1]?.credentials, "same-origin");
});

test("passes page filters and validates the server response", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ items: [sample], nextCursor: "next" }),
    )
    .mockResolvedValueOnce(Response.json({ items: [{}] }));
  const client = createGetriebeClient({ fetch: send });
  assert.equal(
    (await client.worklist({ cursor: "a/b", limit: 10 })).nextCursor,
    "next",
  );
  assert.equal(
    send.mock.calls[0]?.[0],
    "/api/v1/worklist?cursor=a%2Fb&limit=10",
  );
  await assert.rejects(
    client.worklist(),
    (error: unknown) =>
      error instanceof GetriebeError && error.kind === "invalid-response",
  );
});

test.each([
  [401, "unauthenticated"],
  [403, "forbidden"],
  [409, "conflict"],
  [500, "http"],
] as const)("classifies HTTP %i as %s", async (status, kind) => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ type: "urn:problem" }, { status }));
  const client = createGetriebeClient({ fetch: send });
  await assert.rejects(
    client.worklist(),
    (error: unknown) =>
      error instanceof GetriebeError &&
      error.kind === kind &&
      error.problemType === "urn:problem",
  );
});

test("rejects non-local API paths", () => {
  assert.throws(
    () => createGetriebeClient({ apiPath: "https://example.com/api" }),
    TypeError,
  );
  assert.throws(
    () => createGetriebeClient({ apiPath: "//example.com/api" }),
    TypeError,
  );
});

test("rejects optional task fields whose runtime types contradict the public type", async () => {
  for (const invalid of [
    { assignee: { id: "u", displayName: 42 } },
    { role: { key: "r", name: {} } },
    { dueAt: "2026-02-30T23:00:00.000Z" },
    { dueAt: 42 },
  ]) {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ items: [{ ...sample, ...invalid }] }),
      );
    await assert.rejects(
      createGetriebeClient({ fetch: send }).worklist(),
      (error: unknown) =>
        error instanceof GetriebeError && error.kind === "invalid-response",
    );
  }
});

test("preserves a server deadline and the withdrawn task state", async () => {
  const dueAt = "2026-01-01T13:05:42.123Z";
  const withdrawn = { ...sample, state: "withdrawn", dueAt, actions: [] };
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [withdrawn] }));
  const client = createGetriebeClient({ fetch: send });
  assert.deepEqual((await client.worklist()).items, [withdrawn]);
});

test("reads a parallel review member from the worklist response", async () => {
  const review = {
    ...sample,
    multiInstance: { roundId: "round", index: 0, item: "budget" },
    scopePath: [{ id: "scope:3", bpmnElementId: "reviewRound" }],
  };
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [review] }));
  assert.deepEqual(
    (await createGetriebeClient({ fetch: send }).worklist()).items,
    [review],
  );
});

test("rejects login success without a valid profile", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ csrfToken: "t" }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await assert.rejects(
    createGetriebeClient({ fetch: send }).login("u", "p"),
    (error: unknown) =>
      error instanceof GetriebeError && error.kind === "invalid-response",
  );
});

test("anchors requests at the page origin and requires same-origin fetch mode", async () => {
  vi.stubGlobal("location", { origin: "https://app.example" });
  try {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ items: [] }));
    await createGetriebeClient({ fetch: send }).worklist();
    assert.equal(
      send.mock.calls[0]?.[0],
      "https://app.example/api/v1/worklist",
    );
    assert.equal(send.mock.calls[0]?.[1]?.mode, "same-origin");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("rejects path control characters that URL parsing could reinterpret", () => {
  assert.throws(
    () => createGetriebeClient({ apiPath: "/\n/other.example/api" }),
    TypeError,
  );
});

test.each([
  {},
  {
    user: { id: "u", username: "reviewer", displayName: 1 },
    roles: [],
    permissions: [],
  },
  {
    user: { id: "u", username: "reviewer", displayName: "Reviewer" },
    roles: [5],
    permissions: [],
  },
  {
    user: { id: "u", username: "reviewer", displayName: "Reviewer" },
    roles: [],
    permissions: ["unknown"],
  },
])("rejects a malformed login profile", async (body) => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ csrfToken: "t" }))
    .mockResolvedValueOnce(Response.json(body));
  await assert.rejects(
    createGetriebeClient({ fetch: send }).login("u", "p"),
    (error: unknown) =>
      error instanceof GetriebeError && error.kind === "invalid-response",
  );
});
