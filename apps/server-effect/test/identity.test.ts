import assert from "node:assert/strict";
import { Effect } from "effect";
import { test } from "vitest";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  profile,
  startPoolOrder,
} from "../../server-test/support/pool-order.ts";
import { getAccount } from "../src/auth/accounts.ts";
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
