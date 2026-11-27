import assert from "node:assert/strict";
import { test } from "vitest";
import { startCli } from "../../test-support/cli-fixture.ts";
import {
  csrf,
  problem,
  request,
  sessionHeaders,
  signIn,
} from "../../test-support/http-client.ts";
import { profile } from "../../test-support/pool-order.ts";

test("password changes and resets revoke sessions over a real HTTP connection", async (t) => {
  const origin = await startCli(t);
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
  const origin = await startCli(t);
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
  const origin = await startCli(t);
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
