import assert from "node:assert/strict";
import { test } from "vitest";
import { json, problem } from "../../server-test/support/http-client.ts";
import {
  type PoolTask,
  profile,
  startPoolOrder,
} from "../../server-test/support/pool-order.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { listen } from "./fixture.ts";

durableStorageSuite("Effect assignment commands", (storage) => {
  test("rejects an unauthorized release and records only a successful manual release", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const order = await startPoolOrder(origin);
    await json(await order.claim());
    const release = `${order.taskPath}/release`;
    await problem(await order.requester("POST", release), 403, "forbidden");
    await problem(
      await order.reviewer("POST", `${order.taskPath}/attempts`),
      409,
      "task-attempt-unneeded",
    );

    const task = await json<PoolTask>(await order.reviewer("POST", release));
    assert.equal(task.state, "open");
    assert.equal(task.assignee, undefined);
    assert.equal(task.currentAttempt.id, order.task.currentAttempt.id);

    const reviewer = await profile(order.reviewer);
    assert.deepEqual(
      (await order.history())
        .map(({ event, reason, actor }) => [event, reason, actor?.id])
        .slice(1),
      [
        ["claimed", undefined, reviewer.user.id],
        ["released", "manual", reviewer.user.id],
      ],
    );
  });
});
