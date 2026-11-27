import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@getriebe/persistence";
import { createServer, type ServerOptions } from "@getriebe/server-fastify";
import { type TestContext, test, vi } from "vitest";
import {
  cookieFrom,
  csrf,
  login,
  request,
} from "../../server-test/support/http-client.ts";

async function listen(context: TestContext, options: ServerOptions) {
  const app = await createServer(options);
  context.onTestFinished(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, origin };
}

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
