import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@getriebe/persistence";
import { createServer, type ServerOptions } from "@getriebe/server";
import { type TestContext, test, vi } from "vitest";
import { csrf, sessionHeaders } from "../test-support/session-client.ts";

async function listen(context: TestContext, options: ServerOptions) {
  const app = await createServer(options);
  context.onTestFinished(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, origin };
}

function request(
  origin: string,
  path: string,
  options?: RequestInit,
): Promise<Response> {
  return fetch(`${origin}/api/v1${path}`, {
    signal: AbortSignal.timeout(5_000),
    ...options,
  });
}

async function login(
  origin: string,
  username: string,
  password: string,
  headers?: HeadersInit,
): Promise<Response> {
  const configured = new Headers(headers);
  const csrfSession = await csrf(origin, configured.get("Cookie") ?? undefined);
  for (const [name, value] of Object.entries(sessionHeaders(csrfSession))) {
    configured.set(name, value);
  }
  configured.set("Content-Type", "application/json");
  return request(origin, "/login", {
    method: "POST",
    headers: configured,
    body: JSON.stringify({ username, password }),
  });
}

function cookieFrom(response: Response): string {
  const header = response.headers.get("Set-Cookie");
  assert.notEqual(header, null);
  assert.match(header ?? "", /; HttpOnly;/i);
  assert.match(header ?? "", /; SameSite=Strict/i);
  const session = header?.split(";")[0];
  assert.ok(session);
  return session;
}

test("real HTTP login establishes, rotates and revokes a session", async (context) => {
  const { origin } = await listen(context, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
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
  const { origin } = await listen(context, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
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

test("ordered restart preserves the configured admin, hash, roles and account IDs", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "getriebe-server-"));
  context.onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const path = join(directory, "nested", "server.sqlite");
  const storage = { kind: "sqlite", path } as const;
  await assert.rejects(
    createServer({ storage, bootstrap: { demo: false } }),
    /new non-demo installation requires an administrator password/,
  );

  // Server bootstrap writes its marker, all hashed accounts and roles together.
  const first = await listen(context, {
    storage,
    bootstrap: {
      demo: false,
      administrator: { username: "owner", password: "local-owner-credential" },
    },
  });
  const firstLogin = await login(
    first.origin,
    "owner",
    "local-owner-credential",
  );
  const snapshot = (await firstLogin.json()) as unknown;
  assert.equal(firstLogin.status, 200);
  const cookie = cookieFrom(firstLogin);
  assert.equal(
    (await login(first.origin, "requester", "requester")).status,
    401,
  );
  await first.app.close();
  assert.equal(
    (await readFile(path)).includes("local-owner-credential"),
    false,
  );
  const disk = await openSqlite({ path });
  const accountsBefore = await disk.transaction((tx) => tx.list("accounts"));
  assert.equal(accountsBefore.length, 1);
  assert.match(JSON.stringify(accountsBefore), /scrypt-v1\$/);
  await disk.close();

  const restarted = await listen(context, {
    storage,
    bootstrap: {
      demo: false,
      administrator: {
        username: "replacement",
        password: "different-password",
      },
    },
  });
  assert.equal(
    (await request(restarted.origin, "/profile", { headers: { cookie } }))
      .status,
    401,
  );
  const current = await login(
    restarted.origin,
    "owner",
    "local-owner-credential",
  );
  assert.deepEqual(await current.json(), snapshot);
  assert.equal(
    (await login(restarted.origin, "replacement", "different-password")).status,
    401,
  );
  await restarted.app.close();
  const reopened = await openSqlite({ path });
  try {
    assert.deepEqual(
      await reopened.transaction((tx) => tx.list("accounts")),
      accountsBefore,
    );
  } finally {
    await reopened.close();
  }
});

test("profile uses current account state and readiness reflects storage loss", async (context) => {
  const persistence = await openSqlite({ path: ":memory:" });
  context.onTestFinished(() => persistence.close());
  const { origin } = await listen(context, { persistence });
  const loginResponse = await login(origin, "requester", "requester");
  const cookie = cookieFrom(loginResponse);

  await persistence.transaction(async (tx) => {
    const accounts = await tx.list("accounts");
    const requester = accounts.find((record) => {
      const value = record.value;
      return (
        typeof value === "object" &&
        value !== null &&
        "username" in value &&
        value.username === "requester"
      );
    });
    assert.ok(requester);
    const value = requester.value;
    assert.ok(
      typeof value === "object" && value !== null && !Array.isArray(value),
    );
    await tx.put("accounts", requester.id, {
      ...value,
      roles: ["reviewer"],
    });
  });
  const current = await request(origin, "/profile", { headers: { cookie } });
  assert.equal(current.status, 200);
  assert.match(JSON.stringify(await current.json()), /"roles":\["reviewer"\]/);

  await persistence.close();
  const unavailable = await request(origin, "/health/ready");
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { ready: false });
});

test("server reports a bad SQLite data path instead of choosing another adapter", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "getriebe-server-"));
  context.onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "plain-file");
  await writeFile(file, "occupied");
  await assert.rejects(
    createServer({
      storage: { kind: "sqlite", path: join(file, "db.sqlite") },
    }),
    /Could not create the SQLite data directory/,
  );
});

test("write requests need a token from the same session before and after login", async (context) => {
  const { origin } = await listen(context, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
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

test("session ends after eight hours without rolling extension", async (context) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  context.onTestFinished(() => {
    vi.useRealTimers();
  });
  const { origin } = await listen(context, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  const cookie = cookieFrom(await login(origin, "admin", "admin"));
  const fromCookie = () =>
    request(origin, "/profile", { headers: { Cookie: cookie } });
  vi.setSystemTime(Date.now() + 7 * 60 * 60 * 1000);
  assert.equal((await fromCookie()).status, 200);
  await csrf(origin, cookie);
  vi.setSystemTime(Date.now() + 61 * 60 * 1000);
  assert.equal((await fromCookie()).status, 401);
});

test("a trusted loopback TLS terminator receives a Secure, host-only session cookie", async (context) => {
  const { origin } = await listen(context, {
    storage: { kind: "sqlite", path: ":memory:" },
    secureCookies: true,
  });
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
