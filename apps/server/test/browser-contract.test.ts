import assert from "node:assert/strict";
import { test } from "vitest";
import { getAccount } from "../src/auth/accounts.ts";
import { json, problem, request, signIn } from "../test-support/http-client.ts";
import { profile, startPoolOrder } from "../test-support/pool-order.ts";
import { listen, openStorage } from "../test-support/server-fixture.ts";
import { csrf, sessionHeaders } from "../test-support/session-client.ts";

const memory = { kind: "sqlite", path: ":memory:" } as const;

test("local and alternate login issuers have the same worklist permissions and obey account deactivation", async (t) => {
  const persistence = await openStorage(memory);
  t.onTestFinished(() => persistence.close());
  const local = await listen(t, { persistence });
  const { reviewer, admin, worklistPath } = await startPoolOrder(local.origin);
  const original = await profile(reviewer);
  const identity = await persistence.transaction((tx) =>
    getAccount(tx, original.user.id),
  );
  assert.ok(identity);
  const alternate = await listen(t, {
    persistence,
    loginIdentityProvider: async ({ username, password }) =>
      username === "external-reviewer" && password === "fixture-proof"
        ? { userId: identity.id, sessionVersion: identity.sessionVersion }
        : undefined,
  });
  const remoteReviewer = await signIn(
    alternate.origin,
    "external-reviewer",
    "fixture-proof",
  );
  assert.deepEqual(await profile(remoteReviewer), original);
  const work = await json<{ items: unknown[] }>(
    await reviewer("GET", worklistPath),
  );
  assert.equal(work.items.length, 1);
  assert.deepEqual(await json(await remoteReviewer("GET", worklistPath)), work);
  assert.equal((await remoteReviewer("GET", "/admin/problems")).status, 403);
  assert.equal((await reviewer("GET", "/admin/problems")).status, 403);

  await json(
    await admin("PATCH", `/users/${original.user.id}`, { active: false }),
  );
  for (const session of [reviewer, remoteReviewer]) {
    await problem(
      await session("GET", "/profile"),
      401,
      "authentication-required",
    );
    await problem(
      await session("GET", "/worklist"),
      401,
      "authentication-required",
    );
  }
});

test("password changes and resets revoke sessions over a real HTTP connection", async (t) => {
  const { origin } = await listen(t, { storage: memory });
  const admin = await signIn(origin, "admin");
  const original = await signIn(origin, "reviewer");
  const another = await signIn(origin, "reviewer");
  const { user } = await profile(original);
  assert.equal(
    (
      await original("POST", "/profile/password", {
        currentPassword: "reviewer",
        newPassword: "new-reviewer-password",
      })
    ).status,
    204,
  );
  await problem(
    await another("GET", "/profile"),
    401,
    "authentication-required",
  );
  const current = await signIn(origin, "reviewer", "new-reviewer-password");
  assert.equal(
    (
      await admin("POST", `/users/${user.id}/password`, {
        newPassword: "reset-reviewer-password",
      })
    ).status,
    204,
  );
  await problem(
    await current("GET", "/profile"),
    401,
    "authentication-required",
  );
  assert.equal(
    (await profile(await signIn(origin, "reviewer", "reset-reviewer-password")))
      .user.id,
    user.id,
  );
});

test("malformed, unsupported and oversized login bodies retain their problem codes", async (t) => {
  const { origin } = await listen(t, { storage: memory });
  const headers = sessionHeaders(await csrf(origin));
  for (const [body, contentType, status, kind] of [
    [
      JSON.stringify({ username: "admin", password: 123 }),
      "application/json",
      400,
      "invalid-request",
    ],
    [
      "username=admin&password=admin",
      "text/plain",
      415,
      "unsupported-media-type",
    ],
    [
      JSON.stringify({ username: "admin", password: "x".repeat(8192) }),
      "application/json",
      413,
      "payload-too-large",
    ],
  ] as const) {
    await problem(
      await request(origin, "/login", {
        method: "POST",
        headers: { ...headers, "Content-Type": contentType },
        body,
      }),
      status,
      kind,
    );
  }
});

test("login returns a rate-limit problem after the configured quota", async (t) => {
  const { origin } = await listen(t, { storage: memory });
  const headers = {
    ...sessionHeaders(await csrf(origin)),
    "Content-Type": "application/json",
  };
  const attempt = () =>
    request(origin, "/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ username: "reviewer", password: "wrong" }),
    });
  for (let i = 0; i < 20; i++) {
    await problem(await attempt(), 401, "invalid-credentials");
  }
  await problem(await attempt(), 429, "too-many-requests");
});
