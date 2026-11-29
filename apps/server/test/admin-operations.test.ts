import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "vitest";
import {
  json,
  problem,
  request,
  signIn,
} from "../../server-test/support/http-client.ts";
import { defineServiceHandler } from "../src/services/handlers.ts";
import { listen } from "./fixture.ts";

interface Activity {
  readonly id: string;
  readonly instanceId: string;
  readonly versionId: string;
  readonly bpmnElementId: string;
  readonly name: string;
  readonly state: string;
}

interface Execution {
  readonly activities: readonly Activity[];
  readonly waitingJoins: readonly {
    readonly bpmnElementId: string;
    readonly arrived: readonly string[];
    readonly waitingFor: readonly string[];
  }[];
}

test("admin follows report data to a specific execution, retries and sees why the join waits", async (t) => {
  const calls = new Set<string>();
  const handler = defineServiceHandler(
    { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
    (_input, { executionId }) => {
      if (!calls.has(executionId)) {
        calls.add(executionId);
        throw new Error("Fixture failure before external action");
      }
      return { eligible: { kind: "boolean", value: true } };
    },
  );
  const { origin } = await listen(t, {
    examples: true,
    storage: { kind: "sqlite", path: ":memory:" },
    serviceHandlers: new Map([["check-amount", handler]]),
  });
  const admin = await signIn(origin, "admin");
  const reviewer = await signIn(origin, "reviewer");
  await problem(
    await request(origin, "/admin/operations"),
    401,
    "authentication-required",
  );
  await problem(await reviewer("GET", "/admin/operations"), 403, "forbidden");
  await problem(await reviewer("GET", "/admin/activities"), 403, "forbidden");

  const { items } = await json<{
    items: { id: string; bpmnIdentity: { processId: string } }[];
  }>(await admin("GET", "/models"));
  const model = items.find(
    ({ bpmnIdentity }) => bpmnIdentity.processId === "parallelReview",
  );
  assert.ok(model);
  const start = () =>
    admin("POST", `/models/${model.id}/instances`, {
      data: { amount: "100" },
    }).then((response) => json<{ id: string }>(response, 201));
  const first = await start();
  await start();
  const path = `/admin/instances/${first.id}/execution`;
  const inspect = async (state: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const detail = await json<Execution>(await admin("GET", path));
      if (
        detail.activities.find((item) => item.bpmnElementId === "checkAmount")
          ?.state === state
      )
        return detail;
      await delay(20);
    }
    assert.fail(`Expected service state ${state}`);
  };
  const failed = await inspect("failed");
  assert.deepEqual(failed.waitingJoins, []);
  const service = failed.activities.find(({ state }) => state === "failed");
  assert.ok(service);
  assert.equal(service.name, "Check order amount");
  await problem(await reviewer("GET", path), 403, "forbidden");

  const dashboard = await json<{
    activeInstances: number;
    asOf: string;
    backlog: {
      versionId: string;
      bpmnElementId: string;
      counts: Record<string, number>;
    }[];
  }>(await admin("GET", "/admin/operations"));
  assert.equal(dashboard.activeInstances, 2);
  const row = dashboard.backlog.find(
    ({ bpmnElementId }) => bpmnElementId === "checkDocuments",
  );
  assert.ok(row);
  assert.equal(row.counts["under-hour"], 2);
  const filter = new URLSearchParams({
    versionId: row.versionId,
    bpmnElementId: row.bpmnElementId,
    age: "under-hour",
    asOf: dashboard.asOf,
    limit: "1",
  });
  const page = (query: URLSearchParams) =>
    admin("GET", `/admin/activities?${query}`).then((response) =>
      json<{ items: Activity[]; nextCursor?: string }>(response),
    );
  const one = await page(filter);
  assert.ok(one.nextCursor);
  filter.set("cursor", one.nextCursor);
  const two = await page(filter);
  assert.equal(two.nextCursor, undefined);
  assert.equal(one.items.length + two.items.length, row.counts["under-hour"]);
  assert.notEqual(one.items[0]?.id, two.items[0]?.id);

  await json(await admin("POST", `/service-tasks/${service.id}/attempts`), 201);
  const waiting = await inspect("completed");
  assert.deepEqual(waiting.waitingJoins, [
    {
      bpmnElementId: "joinChecks",
      arrived: ["checkAmount"],
      waitingFor: ["checkDocuments"],
    },
  ]);
  const task = waiting.activities.find(
    ({ bpmnElementId }) => bpmnElementId === "checkDocuments",
  );
  assert.ok(task);
  assert.equal((await reviewer("POST", `/tasks/${task.id}/claim`)).status, 200);
  const { currentAttempt } = await json<{ currentAttempt: { id: string } }>(
    await reviewer("GET", `/tasks/${task.id}`),
  );
  assert.equal(
    (
      await reviewer("POST", `/tasks/${task.id}/complete`, {
        attemptId: currentAttempt.id,
        result: {},
      })
    ).status,
    200,
  );
  const completed = await json<Execution>(await admin("GET", path));
  assert.deepEqual(completed.waitingJoins, []);
  assert.equal(
    completed.activities.find(({ id }) => id === task.id)?.state,
    "completed",
  );
  const { status } = await json<{ status: string }>(
    await admin("GET", `/instances/${first.id}`),
  );
  assert.equal(status, "completed");
});
