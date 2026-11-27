import assert from "node:assert/strict";
import {
  openPostgres,
  openSqlite,
  type Persistence,
} from "@getriebe/persistence";
import { type TestContext, test } from "vitest";
import { createServer } from "../src/index.ts";
import {
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "../src/instances/assignment-issues.ts";
import { saveProcessInstance } from "../src/instances/repository.ts";
import { signedClient } from "../test-support/worklist-client.ts";

async function checkOverview(
  persistence: Persistence,
  t: TestContext,
): Promise<void> {
  const app = await createServer({ persistence });
  t.onTestFinished(async () => {
    await app.close();
    await persistence.close();
  });
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const { user } = (await requester("GET", "/profile")).json<{
    user: { id: string };
  }>();
  const now = "2026-11-27T12:00:00.000Z";
  await persistence.transaction(async (tx) => {
    await saveProcessInstance(tx, {
      id: "instance-one",
      modelId: "model-one",
      versionId: "version-one",
      startedBy: user.id,
      createdAt: now,
      updatedAt: now,
      status: "active",
      workflowSnapshot: "snapshot",
      data: { confidential: "private process data" },
      dataVersion: 0,
      issues: [
        {
          type: "https://tokenjanitor.github.io/getriebe/problems/condition-error",
          title: "Condition evaluation failed",
          bpmnElementId: "choice",
          lastOccurredAt: now,
        },
      ],
    });
    await recordAssignmentIssue(
      tx,
      "instance-one",
      { kind: "user-task", id: "task-one" },
      "review",
    );
    await recordAssignmentIssue(
      tx,
      "instance-one",
      { kind: "user-task", id: "task-two" },
      "review-two",
    );
    await recordAssignmentIssue(
      tx,
      "instance-one",
      { kind: "service-task", id: "service-one" },
      "successor",
      "attempt",
    );
    await tx.put("service-executions", "service-one", {
      format: 1,
      execution: JSON.stringify({
        id: "service-one",
        instanceId: "instance-one",
        versionId: "version-one",
        activityId: "activity",
        bpmnElementId: "service",
        handler: "handler",
        inputs: [],
        outputs: [],
        attempts: [
          {
            id: "attempt",
            executionId: "service-one",
            versionId: "version-one",
            state: "failed",
            inputs: {},
            createdAt: now,
            endedAt: now,
            diagnostics: [
              {
                severity: "error",
                code: "internal-secret",
                message: "private technical diagnostic",
              },
            ],
          },
        ],
      }),
    });
  });

  assert.equal(
    (await app.inject({ url: "/api/v1/admin/problems" })).statusCode,
    401,
  );
  assert.equal((await requester("GET", "/admin/problems")).statusCode, 403);
  const first = await admin("GET", "/admin/problems?limit=2");
  assert.equal(first.statusCode, 200, first.payload);
  assert.equal(first.headers["cache-control"], "no-store");
  const firstPage = first.json<{
    items: Array<{ id: string; title: string; lastOccurredAt?: string }>;
    nextCursor: string;
  }>();
  assert.equal(firstPage.items.length, 2);
  assert.ok(firstPage.nextCursor);
  const second = (
    await admin(
      "GET",
      `/admin/problems?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
    )
  ).json<{
    items: Array<{ id: string; title: string; lastOccurredAt?: string }>;
  }>();
  const all = [...firstPage.items, ...second.items];
  assert.equal(all.length, 4);
  assert.equal(new Set(all.map((entry) => entry.id)).size, 4);
  assert.ok(all.every((entry) => entry.lastOccurredAt));
  assert.doesNotMatch(JSON.stringify(all), /private|internal-secret/);
  assert.ok(all.some((entry) => entry.title.includes("external effect")));
  const detail = await requester("GET", "/instances/instance-one");
  assert.equal(detail.statusCode, 200);
  const issues = detail.json<{ issues: unknown[] }>().issues;
  assert.doesNotMatch(
    JSON.stringify(issues),
    /private technical diagnostic|internal-secret/,
  );
  const requesterAttempt = await requester(
    "GET",
    "/service-tasks/service-one/attempts/attempt",
  );
  assert.equal(requesterAttempt.statusCode, 200);
  assert.doesNotMatch(
    requesterAttempt.payload,
    /private technical diagnostic|internal-secret/,
  );
  const adminAttempt = await admin(
    "GET",
    "/service-tasks/service-one/attempts/attempt",
  );
  assert.match(adminAttempt.payload, /private technical diagnostic/);
  await persistence.transaction((tx) =>
    clearAssignmentIssue(tx, "instance-one", {
      kind: "user-task",
      id: "task-one",
    }),
  );
  assert.equal(
    (await admin("GET", "/admin/problems")).json<{ items: unknown[] }>().items
      .length,
    3,
  );
  await persistence.transaction((tx) =>
    clearAssignmentIssue(tx, "instance-one", {
      kind: "service-task",
      id: "service-one",
    }),
  );
  const remaining = (await admin("GET", "/admin/problems")).json<{
    items: Array<{ title: string }>;
  }>().items;
  assert.equal(remaining.length, 3);
  assert.ok(
    remaining.some((entry) => entry.title === "A service task needs attention"),
  );
}

test("administrators can page current problems without exposing private diagnostics on SQLite", async (t) => {
  await checkOverview(await openSqlite({ path: ":memory:" }), t);
});

const postgresUrl = process.env.GETRIEBE_TEST_ADMIN_PROBLEMS_POSTGRES_URL;
test.skipIf(postgresUrl === undefined)(
  "administrative overview and authorization work on PostgreSQL",
  async (t) => {
    assert.ok(postgresUrl);
    await checkOverview(
      await openPostgres({ connectionString: postgresUrl }),
      t,
    );
  },
);
