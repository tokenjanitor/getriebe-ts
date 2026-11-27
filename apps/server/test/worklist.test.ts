import assert from "node:assert/strict";
import { openSqlite } from "@getriebe/persistence";
import { test } from "vitest";
import { createServer } from "../src/index.ts";
import { getTask } from "../src/worklist/repository.ts";
import {
  signedClient,
  orderApprovalXml as xml,
} from "../test-support/worklist-client.ts";

interface Task {
  id: string;
  state: string;
  assignee?: { id: string };
  currentAttempt: { id: string; inputs: Record<string, string | boolean> };
}

test("worklist claims, rejection and completion run through versioned BPMN over HTTP", async (t) => {
  const persistence = await openSqlite({ path: ":memory:" });
  const app = await createServer({ persistence });
  t.onTestFinished(async () => {
    await app.close();
    await persistence.close();
  });
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const user = await admin("POST", "/users", {
    username: "reviewer2",
    password: "reviewer2",
    roles: ["reviewer"],
  });
  assert.equal(user.statusCode, 201, user.payload);
  const second = await signedClient(app, "reviewer2");

  const deployment = await admin("POST", "/deployments", xml);
  assert.equal(deployment.statusCode, 201, deployment.payload);
  const { modelId, versionId } = deployment.json<{
    modelId: string;
    versionId: string;
  }>();
  const place = await requester("POST", `/models/${modelId}/instances`, {
    versionId,
    data: { amount: "9007199254740993" },
  });
  assert.equal(place.statusCode, 201, place.payload);
  const { id: instanceId, status } = place.json<{
    id: string;
    status: string;
  }>();
  assert.equal(status, "active");
  assert.deepEqual((await requester("GET", "/worklist")).json().items, []);
  const { items } = (await reviewer("GET", "/worklist")).json<{
    items: Task[];
  }>();
  const task = items[0];
  assert.ok(task?.id);
  assert.equal(task.currentAttempt, undefined);
  const detail = (await reviewer("GET", `/tasks/${task.id}`)).json<Task>();
  assert.deepEqual(detail.currentAttempt.inputs, {
    amountToReview: "9007199254740993",
  });
  assert.equal(
    (await reviewer("GET", `/instances/${instanceId}`)).statusCode,
    200,
  );

  const claims = await Promise.all([
    reviewer("POST", `/tasks/${task.id}/claim`),
    second("POST", `/tasks/${task.id}/claim`),
  ]);
  assert.deepEqual(
    claims.map(({ statusCode }) => statusCode).sort(),
    [200, 409],
  );
  const winner = claims[0]?.statusCode === 200 ? reviewer : second;
  const loser = winner === reviewer ? second : reviewer;
  const result = {
    attemptId: detail.currentAttempt.id,
    result: { approved: true },
  };
  assert.equal(
    (await loser("POST", `/tasks/${task.id}/complete`, result)).statusCode,
    403,
  );
  assert.equal(
    (
      await winner("POST", `/tasks/${task.id}/complete`, {
        ...result,
        result: { approved: "yes" },
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (await admin("POST", `/tasks/${task.id}/release`)).statusCode,
    200,
  );
  assert.equal(
    (await winner("POST", `/tasks/${task.id}/claim`)).statusCode,
    200,
  );
  const finished = await winner("POST", `/tasks/${task.id}/complete`, result);
  assert.equal(finished.statusCode, 200, finished.payload);
  assert.equal(finished.json<Task>().state, "completed");
  assert.equal(
    (await winner("POST", `/tasks/${task.id}/complete`, result)).statusCode,
    409,
  );
  const summary = (await requester("GET", `/instances/${instanceId}`)).json<{
    status: string;
    data: unknown;
  }>();
  assert.equal(summary.status, "completed");
  assert.deepEqual(summary.data, {
    amount: "9007199254740993",
    approved: true,
  });
  const history = await persistence.transaction(async (tx) =>
    getTask(tx, task.id),
  );
  assert.deepEqual(
    history?.history.map(({ event, sequence }) => [event, sequence]),
    [
      ["created", 1],
      ["claimed", 2],
      ["released", 3],
      ["claimed", 4],
      ["completed", 5],
    ],
  );
});

test("removing a role atomically releases its claim, and missing input waits outside the worklist", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const deployment = await admin("POST", "/deployments", xml);
  assert.equal(deployment.statusCode, 201, deployment.payload);
  const { modelId } = deployment.json<{ modelId: string }>();
  assert.equal(
    (await requester("POST", `/models/${modelId}/instances`, {})).statusCode,
    201,
  );
  assert.deepEqual((await reviewer("GET", "/worklist")).json().items, []);
  assert.equal(
    (
      await requester("POST", `/models/${modelId}/instances`, {
        data: { amount: "42" },
      })
    ).statusCode,
    201,
  );
  const task = (await reviewer("GET", "/worklist")).json<{ items: Task[] }>()
    .items[0];
  assert.ok(task);
  const claim = await reviewer("POST", `/tasks/${task.id}/claim`);
  assert.equal(claim.statusCode, 200);
  const assignee = claim.json<Task>().assignee;
  assert.ok(assignee);
  assert.equal(
    (await admin("PUT", `/users/${assignee.id}/roles`, { roles: [] }))
      .statusCode,
    200,
  );
  const detail = await reviewer("GET", `/tasks/${task.id}`);
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json<Task>().assignee, undefined);
  assert.deepEqual((await reviewer("GET", "/worklist")).json().items, []);
});
