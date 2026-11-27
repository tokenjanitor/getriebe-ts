import assert from "node:assert/strict";
import { test } from "vitest";
import {
  cookieFrom,
  login,
  problem,
  request,
} from "../../server-test/support/http-client.ts";
import {
  browserSessions,
  cookieName,
  sessionDurationMs,
} from "../src/http/browser-session.ts";
import { listen } from "./fixture.ts";

test("session cookies reject a missing or changed signature", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  const signedIn = await login(origin, "reviewer", "reviewer");
  assert.equal(signedIn.status, 200);
  const cookie = cookieFrom(signedIn);

  const [unsigned, signature] = cookie.split(".");
  assert.ok(unsigned);
  assert.ok(signature);
  const changed = signature[0] === "A" ? "B" : "A";
  for (const invalid of [
    unsigned,
    `${unsigned}.${changed}${signature.slice(1)}`,
  ]) {
    await problem(
      await request(origin, "/profile", { headers: { Cookie: invalid } }),
      401,
      "authentication-required",
    );
  }
  assert.equal(
    (await request(origin, "/profile", { headers: { Cookie: cookie } })).status,
    200,
  );
});

test("reading the actor and requesting a CSRF token do not extend the login lifetime", () => {
  let now = 0;
  const sessions = browserSessions(false, () => now);
  const signedIn = sessions.open(undefined);
  const actor = {
    userId: "user",
    sessionVersion: "version",
    expiresAt: sessionDurationMs,
  };
  signedIn.signIn(actor);
  assert.ok(signedIn.cookie);
  const [pair] = signedIn.cookie.split(";");
  const value = pair?.slice(cookieName.length + 1);
  assert.ok(value);

  now = sessionDurationMs - 1;
  const refreshed = sessions.open(value);
  assert.deepEqual(refreshed.actor, actor);
  const token = refreshed.csrf();
  assert.equal(refreshed.cookie, undefined);

  now = sessionDurationMs;
  const expired = sessions.open(value);
  assert.equal(expired.actor, undefined);
  assert.equal(expired.allows(token), false);
  assert.notEqual(expired.csrf(), token);
  assert.ok(expired.cookie);
});

test("the external origin uses the last forwarding values from a loopback terminator", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
    secureCookies: true,
  });
  const headers = {
    "X-Forwarded-Host": "earlier.example, getriebe.example",
    "X-Forwarded-Proto": "http, https",
  };
  await problem(
    await login(origin, "reviewer", "reviewer", {
      ...headers,
      Origin: "http://earlier.example",
    }),
    403,
    "origin-not-allowed",
  );
  const signedIn = await login(origin, "reviewer", "reviewer", {
    ...headers,
    Origin: "https://getriebe.example",
  });
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.headers.get("Set-Cookie") ?? "", /; Secure(?:;|$)/i);
});
