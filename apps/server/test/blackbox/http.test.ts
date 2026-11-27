import assert from "node:assert/strict";
import { test } from "vitest";
import { startCli } from "../../test-support/cli-fixture.ts";
import {
  cookieFrom,
  csrf,
  login,
  request,
  sessionHeaders,
} from "../../test-support/http-client.ts";

test("real HTTP login establishes, rotates and revokes a session", async (context) => {
  const origin = await startCli(context);
  const ready = await request(origin, "/health/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ready: true });
  assert.equal((await request(origin, "/profile")).status, 401);

  const badPassword = await login(origin, "admin", "wrong");
  const unknownUser = await login(origin, "unregistered", "wrong");
  assert.equal(badPassword.status, 401);
  assert.equal(unknownUser.status, 401);
  assert.equal(badPassword.headers.get("Set-Cookie"), null);
  assert.deepEqual(await badPassword.json(), await unknownUser.json());

  const signedIn = await login(origin, "admin", "admin");
  assert.equal(signedIn.status, 200);
  const firstCookie = cookieFrom(signedIn);
  const profile = (await signedIn.json()) as unknown;
  assert.match(
    JSON.stringify(profile),
    /"permissions":\["admin","model_manage","process_start"\]/,
  );
  assert.doesNotMatch(JSON.stringify(profile), /password|sessionVersion/);

  const profileResponse = await request(origin, "/profile", {
    headers: { cookie: firstCookie },
  });
  assert.deepEqual(await profileResponse.json(), profile);
  const secondLogin = await login(origin, "admin", "admin", {
    Cookie: firstCookie,
  });
  const secondCookie = cookieFrom(secondLogin);
  assert.notEqual(firstCookie, secondCookie);
  assert.equal(
    (await request(origin, "/profile", { headers: { cookie: firstCookie } }))
      .status,
    401,
  );
  const logout = await request(origin, "/logout", {
    method: "POST",
    headers: { ...sessionHeaders(await csrf(origin, secondCookie)), origin },
  });
  assert.equal(logout.status, 204);
  assert.equal(await logout.text(), "");
  assert.equal(
    (await request(origin, "/profile", { headers: { cookie: secondCookie } }))
      .status,
    401,
  );
});

test("origin and input requirements are applied to HTTP login and logout", async (context) => {
  const origin = await startCli(context);
  const forbidden = await login(origin, "admin", "admin", {
    Origin: "https://different.example",
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get("Set-Cookie"), null);

  const unsupported = await request(origin, "/login", {
    method: "POST",
    headers: sessionHeaders(await csrf(origin)),
    body: "username=admin&password=admin",
  });
  assert.equal(unsupported.status, 415);

  const invalid = await request(origin, "/login", {
    method: "POST",
    headers: {
      ...sessionHeaders(await csrf(origin)),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ username: "admin", password: 123 }),
  });
  assert.equal(invalid.status, 400);

  const signedIn = await login(origin, "reviewer", "reviewer", {
    Origin: origin,
  });
  const cookie = cookieFrom(signedIn);
  assert.match(JSON.stringify(await signedIn.json()), /"roles":\["reviewer"\]/);
  const deniedLogout = await request(origin, "/logout", {
    method: "POST",
    headers: {
      ...sessionHeaders(await csrf(origin, cookie)),
      Origin: "https://different.example",
    },
  });
  assert.equal(deniedLogout.status, 403);
  assert.equal(
    (await request(origin, "/profile", { headers: { cookie } })).status,
    200,
  );
});

test("write requests need a token from the same session before and after login", async (context) => {
  const origin = await startCli(context);
  const before = await csrf(origin);
  const cookieHeader = {
    Cookie: before.cookie,
    "Content-Type": "application/json",
  };
  const loginBody = JSON.stringify({ username: "admin", password: "admin" });
  for (const headers of [
    cookieHeader,
    { ...cookieHeader, "X-CSRF-Token": "incorrect" },
  ]) {
    const response = await request(origin, "/login", {
      method: "POST",
      headers,
      body: loginBody,
    });
    assert.equal(response.status, 403);
    assert.equal(
      response.headers.get("Content-Type")?.split(";")[0],
      "application/problem+json",
    );
    assert.match(JSON.stringify(await response.json()), /invalid-csrf-token/);
  }

  const response = await request(origin, "/login", {
    method: "POST",
    headers: { ...sessionHeaders(before), "Content-Type": "application/json" },
    body: loginBody,
  });
  assert.equal(response.status, 200);
  const cookie = cookieFrom(response);
  assert.notEqual(cookie, before.cookie);
  const stale = await request(origin, "/logout", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": before.csrfToken },
  });
  assert.equal(stale.status, 403);
  const different = await csrf(origin);
  const mismatched = await request(origin, "/logout", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": different.csrfToken },
  });
  assert.equal(mismatched.status, 403);
  const active = await csrf(origin, cookie);
  assert.equal(
    (await request(origin, "/profile", { headers: { Cookie: cookie } })).status,
    200,
  );
  assert.equal(
    (
      await request(origin, "/logout", {
        method: "POST",
        headers: sessionHeaders(active),
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await request(origin, "/logout", {
        method: "POST",
        headers: sessionHeaders(active),
      })
    ).status,
    401,
  );
});

test("a trusted loopback TLS terminator receives a Secure, host-only session cookie", async (context) => {
  const origin = await startCli(context, undefined, { secureCookies: true });
  const external = "https://getriebe.example";
  const forwarded = {
    "X-Forwarded-Proto": "https",
    "X-Forwarded-Host": "getriebe.example",
  };
  const tokenResponse = await request(origin, "/session/csrf", {
    headers: forwarded,
  });
  assert.equal(tokenResponse.status, 200);
  const cookie = cookieFrom(tokenResponse);
  const attributes = tokenResponse.headers.get("Set-Cookie") ?? "";
  assert.match(attributes, /; Secure(?:;|$)/i);
  assert.match(attributes, /; Path=\/api\/v1(?:;|$)/i);
  assert.doesNotMatch(attributes, /; Domain=/i);
  const { csrfToken } = (await tokenResponse.json()) as { csrfToken: string };
  const authenticated = await request(origin, "/login", {
    method: "POST",
    headers: {
      ...forwarded,
      Cookie: cookie,
      Origin: external,
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  assert.equal(authenticated.status, 200);
  assert.match(
    authenticated.headers.get("Set-Cookie") ?? "",
    /; Secure(?:;|$)/i,
  );
});
