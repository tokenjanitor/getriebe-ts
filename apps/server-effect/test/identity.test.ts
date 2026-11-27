import assert from "node:assert/strict";
import { Effect } from "effect";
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
import { findAccountByUsername, getAccount } from "../src/auth/accounts.ts";
import { bootstrapAccounts } from "../src/auth/bootstrap.ts";
import { makeLogin } from "../src/auth/identity.ts";
import { listen, openStorage } from "./fixture.ts";

const memory = { kind: "sqlite", path: ":memory:" } as const;

test("local and alternate login issuers have the same worklist permissions and obey account deactivation", async (t) => {
  const store = await openStorage(memory);
  const { transactions } = store;
  t.onTestFinished(() => store.close());
  const local = await listen(t, { transactions });
  const { reviewer, admin, worklistPath } = await startPoolOrder(local.origin);
  const original = await profile(reviewer);
  const identity = await Effect.runPromise(
    transactions.run((tx) => getAccount(tx, original.user.id)),
  );
  assert.ok(identity);
  const alternate = await listen(t, {
    transactions,
    loginIdentityProvider: ({ username, password }) =>
      Effect.succeed(
        username === "external-reviewer" && password === "fixture-proof"
          ? { userId: identity.id, sessionVersion: identity.sessionVersion }
          : undefined,
      ),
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

test("an unexpected login provider failure is a generic HTTP problem", async (t) => {
  const { origin } = await listen(t, {
    storage: memory,
    loginIdentityProvider: () => Effect.die(new Error("provider defect")),
  });
  await problem(
    await login(origin, "external", "proof"),
    500,
    "internal-error",
  );
});

test("the session actor retains only identity and credential version from the login provider", async (t) => {
  const storage = await openStorage(memory);
  t.onTestFinished(() => storage.close());
  const { transactions } = storage;
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* bootstrapAccounts(transactions, {});
      const account = yield* transactions.run((tx) =>
        findAccountByUsername(tx, "admin"),
      );
      assert.ok(account);
      const login = makeLogin(transactions, 8_000, () =>
        Effect.succeed({
          userId: account.id,
          sessionVersion: account.sessionVersion,
          roles: ["provider-admin"],
          permissions: ["provider-admin"],
        }),
      );
      const { actor } = yield* login({
        username: "external",
        password: "proof",
      });
      assert.deepEqual(actor, {
        userId: account.id,
        sessionVersion: account.sessionVersion,
        expiresAt: actor.expiresAt,
      });
    }),
  );
});
