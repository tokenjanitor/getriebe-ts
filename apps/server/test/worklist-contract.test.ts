import assert from "node:assert/strict";
import { test } from "vitest";
import { json, request, signIn } from "../test-support/http-client.ts";
import {
  type PoolTask,
  profile,
  startPoolOrder,
} from "../test-support/pool-order.ts";
import { durableStorageSuite, listen } from "../test-support/server-fixture.ts";
import { orderApprovalXml } from "../test-support/workflow-fixtures.ts";

durableStorageSuite("HTTP worklist and model contract", (storage) => {
  test("a competing pool claim produces exactly one assignee and audit event", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const order = await startPoolOrder(origin);
    await json(
      await order.admin("POST", "/users", {
        username: "reviewer2",
        password: "reviewer2",
        roles: ["reviewer"],
      }),
      201,
    );
    const second = await signIn(origin, "reviewer2");
    const contenders = await Promise.all([
      profile(order.reviewer),
      profile(second),
    ]);
    const claims = await Promise.all([order.claim(), order.claim(second)]);
    assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 409]);
    const winner = contenders[claims.findIndex(({ status }) => status === 200)];
    assert.ok(winner);
    const task = await json<PoolTask>(await order.admin("GET", order.taskPath));
    assert.equal(task.assignee?.id, winner.user.id);
    const history = (await order.history()).filter(
      ({ event }) => event === "claimed",
    );
    assert.deepEqual(
      history.map(({ actor }) => actor?.id),
      [winner.user.id],
    );
  });

  test("a claim concurrent with role removal leaves no unauthorized assignment", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const order = await startPoolOrder(origin);
    const { user } = await profile(order.reviewer);
    const rolesPath = `/users/${user.id}/roles`;
    const revoke = () => order.admin("PUT", rolesPath, { roles: [] });
    const [claim, removal] = await Promise.all([order.claim(), revoke()]);
    // A serializable adapter can reject either racing transaction.
    await json(removal.status === 409 ? await revoke() : removal);
    const task = await json<PoolTask>(await order.admin("GET", order.taskPath));
    assert.equal(task.state, "open");
    assert.equal(task.assignee, undefined);
    assert.ok([403, 404].includes((await order.complete()).status));
    const history = (await order.history()).slice(1);
    if (claim.status === 200) {
      assert.deepEqual(
        history.map(({ event, reason }) => [event, reason]),
        [
          ["claimed", undefined],
          ["released", "role_revoked"],
        ],
      );
    } else {
      assert.ok([403, 404, 409].includes(claim.status));
      assert.deepEqual(history, []);
    }
  });

  test("concurrent deployments agree with version history and explicit start selection", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    const requester = await signIn(origin, "requester");
    type Version = {
      modelId: string;
      versionId: string;
      versionNumber: number;
    };
    const deploy = () => admin("POST", "/deployments", orderApprovalXml);
    const first = await json<Version>(await deploy(), 201);
    const replies = await Promise.all([deploy(), deploy()]);
    const stored = [first];
    for (const response of replies) {
      if (response.status === 409) {
        const conflict = await json<{ type: string }>(response, 409);
        assert.ok(conflict.type.endsWith("/storage-conflict"));
      } else {
        stored.push(await json<Version>(response, 201));
      }
    }
    assert.ok(stored.length >= 2);
    const numbers = stored
      .map((item) => item.versionNumber)
      .sort((a, b) => a - b);
    assert.deepEqual(
      numbers,
      stored.map((_, index) => index + 1),
    );
    assert.equal(
      new Set(stored.map(({ versionId }) => versionId)).size,
      stored.length,
    );
    const base = `/models/${first.modelId}`;
    const { items: versions } = await json<{ items: { id: string }[] }>(
      await admin("GET", `${base}/versions`),
    );
    assert.deepEqual(
      new Set(versions.map(({ id }) => id)),
      new Set(stored.map(({ versionId }) => versionId)),
    );
    const { items: events } = await json<{ items: { versionId: string }[] }>(
      await admin("GET", `${base}/history`),
    );
    assert.deepEqual(
      events.map(({ versionId }) => versionId).sort(),
      stored.map(({ versionId }) => versionId).sort(),
    );
    const instance = await json<{ versionId: string }>(
      await requester("POST", `${base}/instances`, {
        versionId: first.versionId,
        data: { amount: "23" },
      }),
      201,
    );
    assert.equal(instance.versionId, first.versionId);
  });
});

test("access matrices distinguish participants' historical visibility from mutation permission", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  const order = await startPoolOrder(origin);
  await json(
    await order.admin("POST", "/users", {
      username: "outsider",
      password: "outsider",
    }),
    201,
  );
  await json(
    await order.admin("POST", "/users", {
      username: "current",
      password: "current",
      roles: ["reviewer"],
    }),
    201,
  );
  const outsider = await signIn(origin, "outsider");
  const current = await signIn(origin, "current");
  await json(await order.claim());
  const { user } = await profile(order.reviewer);
  await json(
    await order.admin("PUT", `/users/${user.id}/roles`, { roles: [] }),
  );
  for (const path of [
    order.instancePath,
    order.taskPath,
    order.attemptPath,
    order.historyPath,
  ]) {
    for (const [actor, expected] of [
      [outsider, 404],
      [order.reviewer, 200],
      [current, 200],
      [order.admin, 200],
    ] as const) {
      const response = await actor("GET", path);
      assert.equal(response.status, expected, path);
      await response.body?.cancel();
    }
    assert.equal((await request(origin, path)).status, 401);
  }
  for (const actor of [outsider, order.reviewer]) {
    const page = await json<{ items: unknown[] }>(
      await actor("GET", order.worklistPath),
    );
    assert.deepEqual(page.items, []);
  }
  assert.equal((await order.complete()).status, 403);
  assert.equal((await order.complete(order.admin)).status, 403);
  await json(await order.claim(current));
  await json(await order.complete(current));
});
