import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@getriebe/persistence";
import { test } from "vitest";
import {
  assignmentIssues,
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "../src/instances/assignment-issues.ts";

test("open transition problems survive restart, deduplicate by source, and clear independently", async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), "getriebe-assignment-issues-"),
  );
  const path = join(directory, "state.db");
  const first = await openSqlite({ path });
  await first.transaction(async (tx) => {
    await recordAssignmentIssue(
      tx,
      "instance",
      { kind: "user-task", id: "one" },
      "target-a",
    );
    await recordAssignmentIssue(
      tx,
      "instance",
      { kind: "user-task", id: "one" },
      "target-b",
    );
    await recordAssignmentIssue(
      tx,
      "instance",
      { kind: "user-task", id: "two" },
      "target-c",
    );
    await recordAssignmentIssue(
      tx,
      "other-instance",
      { kind: "user-task", id: "one" },
      "target-d",
    );
  });
  await first.close();
  const reopened = await openSqlite({ path });
  t.onTestFinished(async () => {
    await reopened.close();
    await rm(directory, { recursive: true, force: true });
  });
  await reopened.transaction(async (tx) => {
    const issues = await assignmentIssues(tx, "instance");
    assert.equal(issues.length, 2);
    assert.equal(
      issues.find((issue) => issue.taskId === "one")?.bpmnElementId,
      "target-b",
    );
    await clearAssignmentIssue(tx, "instance", {
      kind: "user-task",
      id: "one",
    });
    assert.deepEqual(
      (await assignmentIssues(tx, "instance")).map((issue) => issue.taskId),
      ["two"],
    );
    assert.equal((await assignmentIssues(tx, "other-instance")).length, 1);
  });
});
