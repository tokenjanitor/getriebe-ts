import assert from "node:assert/strict";
import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import { test } from "vitest";
import {
  json,
  login,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  profile,
  startPoolOrder,
} from "../../server-test/support/pool-order.ts";
import { getAccount } from "../src/auth/accounts.ts";
import { listen, openStorage } from "./server-fixture.ts";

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
  await problem(
    await login(alternate.origin, "external-reviewer", "fixture-proof"),
    401,
    "invalid-credentials",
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

test("re-checks current administrator permission in the write transaction", async (t) => {
  const store = await openStorage(memory);
  t.onTestFinished(() => store.close());
  const preflight = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pauseActor: string | undefined;
  const persistence: Persistence = {
    capabilities: store.capabilities,
    close: () => store.close(),
    async transaction<T>(
      work: (tx: StorageTransaction) => T | Promise<T>,
    ): Promise<T> {
      let isPreflight = false;
      const result = await store.transaction((tx) =>
        work({
          ...tx,
          get(namespace, id) {
            if (namespace === "accounts" && id === pauseActor) {
              pauseActor = undefined;
              isPreflight = true;
            }
            return tx.get(namespace, id);
          },
        }),
      );
      if (isPreflight) {
        preflight.resolve();
        await resume.promise;
      }
      return result;
    },
  };
  const { origin } = await listen(t, { persistence });
  const admin = await signIn(origin, "admin");
  const { id } = await json<{ id: string }>(
    await admin("POST", "/users", {
      username: "delegate",
      password: "delegate",
      administrator: true,
    }),
    201,
  );
  const delegate = await signIn(origin, "delegate");
  pauseActor = id;
  const pending = delegate("POST", "/users", {
    username: "blocked-user",
    password: "pw",
  });
  try {
    await preflight.promise;
    await json(await admin("PATCH", `/users/${id}`, { administrator: false }));
  } finally {
    resume.resolve();
  }
  await problem(await pending, 403, "forbidden");
  const current = await json<{ permissions: string[] }>(
    await delegate("GET", "/profile"),
  );
  assert.deepEqual(current.permissions, []);
  await problem(await delegate("GET", "/users"), 403, "forbidden");
  const { items } = await json<{ items: { username: string }[] }>(
    await admin("GET", "/users"),
  );
  assert.equal(
    items.some((account) => account.username === "blocked-user"),
    false,
  );
});

test("rejects JSON prototype properties before applying the browser write", async (t) => {
  const { origin } = await listen(t, { storage: memory });
  const admin = await signIn(origin, "admin");
  await problem(
    await admin("POST", "/logout", {
      nested: { constructor: { prototype: {} } },
    }),
    400,
    "invalid-request",
  );
  assert.equal((await admin("GET", "/profile")).status, 200);
});
