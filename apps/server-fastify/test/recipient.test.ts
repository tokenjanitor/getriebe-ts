import assert from "node:assert/strict";
import { openSqlite } from "@getriebe/persistence";
import { test } from "vitest";
import { saveAccount } from "../src/auth/accounts.ts";
import {
  RecipientResolutionError,
  resolveRecipient,
} from "../src/worklist/recipient.ts";
import { getTask } from "../src/worklist/repository.ts";

test("personal recipient resolves known active and inactive accounts, and rejects absent or unknown IDs", async (t) => {
  const persistence = await openSqlite({ path: ":memory:" });
  t.onTestFinished(() => persistence.close());
  await persistence.transaction(async (tx) => {
    for (const [id, active] of [
      ["active", true],
      ["inactive", false],
    ] as const) {
      await saveAccount(tx, {
        id,
        username: id,
        displayName: id,
        active,
        roles: [],
        permissions: [],
        passwordHash: "not-used",
        sessionVersion: "not-used",
      });
    }
    assert.deepEqual(await resolveRecipient(tx, "active"), {
      id: "active",
      displayName: "active",
    });
    assert.deepEqual(await resolveRecipient(tx, "inactive"), {
      id: "inactive",
      displayName: "inactive",
    });
    for (const value of [undefined, "", "   ", "unknown", " active "]) {
      await assert.rejects(
        resolveRecipient(tx, value),
        RecipientResolutionError,
      );
    }
  });
});

test("corrupt personal assignment does not silently become a role-pool task", async (t) => {
  const persistence = await openSqlite({ path: ":memory:" });
  t.onTestFinished(() => persistence.close());
  await persistence.transaction(async (tx) => {
    await tx.put("user-tasks", "task", {
      format: 1,
      task: JSON.stringify({
        id: "task",
        assignmentKind: "personal",
        roleKey: "reviewer",
        role: { key: "reviewer", name: "Reviewer" },
        attempts: [],
        history: [],
      }),
    });
    await assert.rejects(
      getTask(tx, "task"),
      /Invalid stored user task assignment/,
    );
  });
});
