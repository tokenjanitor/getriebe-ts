import assert from "node:assert/strict";
import { test } from "vitest";
import {
  AssignmentError,
  assertCanAct,
  availableActions,
  seesWorkItem,
  type TaskActor,
  type TaskAssignment,
} from "./src/index.ts";

const anna: TaskActor = {
  id: "anna",
  displayName: "Anna",
  roles: ["reviewer"],
  administrator: false,
};
const bob: TaskActor = { ...anna, id: "bob", displayName: "Bob" };
const admin: TaskActor = {
  ...bob,
  roles: [],
  administrator: true,
};

test("role-pool tasks remain available to each role member", () => {
  const task: TaskAssignment = { state: "open", roleKey: "reviewer" };
  for (const actor of [anna, bob]) {
    assert.equal(seesWorkItem(task, actor), true);
    assert.deepEqual(availableActions(task, actor), ["claim"]);
    assert.doesNotThrow(() => assertCanAct(task, actor, "claim"));
  }
  assert.equal(seesWorkItem(task, admin), false);
});

test("personal tasks do not require a role and cannot be completed by another account", () => {
  const task: TaskAssignment = {
    state: "open",
    recipientId: "anna",
    assignee: { id: "anna", displayName: "Anna" },
  };
  const withoutRole = { ...anna, roles: [] };
  assert.equal(seesWorkItem(task, withoutRole), true);
  assert.deepEqual(availableActions(task, withoutRole), ["complete"]);
  assert.doesNotThrow(() => assertCanAct(task, withoutRole, "complete"));
  assert.equal(seesWorkItem(task, bob), false);
  assert.deepEqual(availableActions(task, bob), []);
  assert.throws(() => assertCanAct(task, bob, "complete"), AssignmentError);
  assert.deepEqual(availableActions(task, admin), []);
  assert.throws(
    () => assertCanAct(task, withoutRole, "release"),
    AssignmentError,
  );
  assert.throws(() => assertCanAct(task, admin, "release"), AssignmentError);
});

test("personal tasks with a modeled role require both identity and current role", () => {
  const task: TaskAssignment = {
    state: "open",
    roleKey: "reviewer",
    recipientId: "anna",
    assignee: { id: "anna", displayName: "Anna" },
  };
  assert.doesNotThrow(() => assertCanAct(task, anna, "complete"));
  assert.equal(seesWorkItem(task, bob), false);
  assert.throws(() => assertCanAct(task, bob, "complete"), AssignmentError);
  const withoutRole = { ...anna, roles: [] };
  assert.equal(seesWorkItem(task, withoutRole), false);
  assert.throws(
    () => assertCanAct(task, withoutRole, "complete"),
    AssignmentError,
  );
});

test("a personal task with missing assignee never becomes claimable", () => {
  const task: TaskAssignment = {
    state: "open",
    roleKey: "reviewer",
    recipientId: "anna",
  };
  assert.equal(seesWorkItem(task, bob), false);
  assert.throws(() => assertCanAct(task, bob, "claim"), AssignmentError);
  assert.deepEqual(availableActions(task, anna), []);
  assert.throws(() => assertCanAct(task, anna, "claim"), AssignmentError);
});

test("an unconstrained task is not eligible for any actor", () => {
  const task: TaskAssignment = { state: "open" };
  assert.equal(seesWorkItem(task, anna), false);
  assert.deepEqual(availableActions(task, anna), []);
  assert.throws(() => assertCanAct(task, anna, "claim"), AssignmentError);
});
