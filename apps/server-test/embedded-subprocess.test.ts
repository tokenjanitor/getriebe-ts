import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { startCli } from "./support/cli-fixture.ts";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "./support/http-client.ts";
import { sqliteStorage } from "./support/storage-fixture.ts";

const xml = readFileSync(
  new URL(
    "../../packages/bpmn/fixtures/embedded-parallel-ends.bpmn",
    import.meta.url,
  ),
  "utf8",
);

interface Task {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly role: { readonly key: string };
}

test("the Effect worklist opens one outer task after both internal role tasks", async (t) => {
  const origin = await startCli(t, await sqliteStorage(t));
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const { features } = await json<{
    features: { id: string; status: string }[];
  }>(await admin("GET", "/capabilities"));
  assert.equal(
    features.find(({ id }) => id === "embedded-subprocess")?.status,
    "supported",
  );
  const actors = [];
  for (const role of ["budget-reviewer", "purchasing-reviewer"]) {
    await json(await admin("POST", "/roles", { key: role, name: role }), 201);
    await json(
      await admin("POST", "/users", {
        username: role,
        password: role,
        roles: [role],
      }),
      201,
    );
    actors.push([role, await signIn(origin, role)] as const);
  }
  const { modelId, versionId, validation } = await json<{
    modelId: string;
    versionId: string;
    validation: { behavioralChecks: { result: string }[] };
  }>(await admin("POST", "/deployments", xml), 201);
  assert.ok(validation.behavioralChecks.length > 0);
  assert.ok(
    validation.behavioralChecks.every(({ result }) => result === "proven"),
  );

  async function complete(actor: HttpClient, task: Task) {
    const path = `/tasks/${task.id}`;
    await json(await actor("POST", `${path}/claim`));
    const { currentAttempt } = await json<{ currentAttempt: { id: string } }>(
      await actor("GET", path),
    );
    const payload = { attemptId: currentAttempt.id, result: {} };
    await json(await actor("POST", `${path}/complete`, payload));
    return () => actor("POST", `${path}/complete`, payload);
  }

  for (const order of [actors, actors.toReversed()]) {
    const { id } = await json<{ id: string }>(
      await requester("POST", `/models/${modelId}/instances`, {
        versionId,
        data: {},
      }),
      201,
    );
    const list = async (actor: HttpClient) =>
      (
        await json<{ items: Task[] }>(
          await actor("GET", `/worklist?instanceId=${id}`),
        )
      ).items;
    const instance = async () =>
      json<{ status: string; userTasks: Task[] }>(
        await requester("GET", `/instances/${id}`),
      );
    assert.deepEqual(
      (await instance()).userTasks
        .map(({ bpmnElementId }) => bpmnElementId)
        .sort(),
      ["checkBudget", "checkPurchasing"],
    );
    assert.deepEqual(await list(requester), []);
    let replay: (() => Promise<Response>) | undefined;
    for (const [index, [role, actor]] of order.entries()) {
      const tasks = await list(actor);
      assert.equal(tasks.length, 1);
      const [task] = tasks;
      assert.ok(task);
      assert.equal(task.role.key, role);
      replay = await complete(actor, task);
      if (index === 0) {
        const partial = await instance();
        assert.equal(partial.status, "active");
        assert.equal(partial.userTasks.length, 1);
        assert.notEqual(partial.userTasks[0]?.id, task.id);
        assert.deepEqual(await list(requester), []);
      }
    }
    assert.ok(replay);
    await problem(await replay(), 409, "task-not-open");
    const ready = await instance();
    assert.equal(ready.status, "active");
    assert.deepEqual(
      ready.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      ["reviewResult"],
    );
    const [followUp] = await list(requester);
    assert.ok(followUp);
    assert.equal(followUp.id, ready.userTasks[0]?.id);
    await complete(requester, followUp);
    const done = await instance();
    assert.equal(done.status, "completed");
    assert.deepEqual(done.userTasks, []);
  }
});
