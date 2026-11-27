import { randomUUID } from "node:crypto";
import type { BpmnDataOutput } from "@getriebe/bpmn";
import type { JsonValue, StorageTransaction } from "@getriebe/persistence";
import type { Person, TaskActor, TaskAssignment } from "@getriebe/resource";
import type { Account } from "../auth/accounts.ts";
import {
  retainRoleReference,
  retainUserReference,
} from "../auth/references.ts";

export type WireData = Readonly<Record<string, string | boolean>>;

export interface RoleSnapshot {
  readonly key: string;
  readonly name: string;
}

export interface TaskAttempt {
  readonly id: string;
  readonly taskId: string;
  readonly versionId: string;
  readonly inputs: WireData;
  readonly state: "current" | "completed" | "superseded";
  readonly datasetVersion?: number;
  readonly result?: WireData;
}

type EventOrigin =
  | { readonly origin: "user"; readonly actor: Person }
  | { readonly origin: "system"; readonly causedBy?: Person };
type EventContent = EventOrigin & {
  readonly event:
    | "created"
    | "claimed"
    | "released"
    | "completed"
    | "data_conflict"
    | "attempt_started";
  readonly reason?: "manual" | "role_revoked" | "user_deactivated";
  readonly recipient?: Person;
  readonly attemptId?: string;
  readonly result?: WireData;
};

export type TaskEvent = EventContent & {
  readonly sequence: number;
  readonly at: string;
};

export interface UserTask extends TaskAssignment {
  readonly assignmentKind?: "role" | "personal";
  readonly id: string;
  readonly modelId: string;
  readonly instanceId: string;
  readonly versionId: string;
  readonly activityId: string;
  readonly bpmnElementId: string;
  readonly role?: RoleSnapshot;
  readonly createdAt: string;
  readonly outputs: readonly BpmnDataOutput[];
  readonly attempts: readonly TaskAttempt[];
  readonly conflictedAttemptId?: string;
  readonly history: readonly TaskEvent[];
}

type NewTask = Omit<
  UserTask,
  | "id"
  | "assignmentKind"
  | "roleKey"
  | "state"
  | "assignee"
  | "createdAt"
  | "attempts"
  | "history"
>;

function decodeTask(value: JsonValue, id: string): UserTask {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("format" in value) ||
    value.format !== 1 ||
    !("task" in value) ||
    typeof value.task !== "string"
  ) {
    throw new Error("Invalid stored user task");
  }
  const entry: unknown = JSON.parse(value.task);
  if (
    entry === null ||
    typeof entry !== "object" ||
    !("id" in entry) ||
    entry.id !== id ||
    !("attempts" in entry) ||
    !Array.isArray(entry.attempts) ||
    !("history" in entry) ||
    !Array.isArray(entry.history)
  ) {
    throw new Error("Invalid stored user task contents");
  }
  const roleKey = "roleKey" in entry ? entry.roleKey : undefined;
  const recipientId = "recipientId" in entry ? entry.recipientId : undefined;
  const role = "role" in entry ? entry.role : undefined;
  const assignee = "assignee" in entry ? entry.assignee : undefined;
  const assignmentKind =
    "assignmentKind" in entry ? entry.assignmentKind : undefined;
  if (
    (assignmentKind !== undefined &&
      assignmentKind !== "role" &&
      assignmentKind !== "personal") ||
    (assignmentKind === "personal" && recipientId === undefined) ||
    (assignmentKind === "role" && recipientId !== undefined) ||
    (assignmentKind === undefined && recipientId !== undefined) ||
    (roleKey === undefined && recipientId === undefined) ||
    (roleKey !== undefined &&
      (typeof roleKey !== "string" || roleKey.length === 0)) ||
    (recipientId !== undefined &&
      (typeof recipientId !== "string" || recipientId.length === 0)) ||
    (roleKey === undefined && role !== undefined) ||
    (roleKey !== undefined &&
      (role === null ||
        typeof role !== "object" ||
        !("key" in role) ||
        role.key !== roleKey)) ||
    (recipientId !== undefined &&
      (assignee === null ||
        typeof assignee !== "object" ||
        !("id" in assignee) ||
        assignee.id !== recipientId))
  ) {
    throw new Error("Invalid stored user task assignment");
  }
  return entry as UserTask;
}

export async function getTask(
  tx: StorageTransaction,
  id: string,
): Promise<UserTask | undefined> {
  const entry = await tx.get("user-tasks", id);
  return entry === undefined ? undefined : decodeTask(entry, id);
}

export async function listTasks(
  tx: StorageTransaction,
): Promise<readonly UserTask[]> {
  return (await tx.list("user-tasks")).map(({ value, id }) =>
    decodeTask(value, id),
  );
}

export async function saveTask(
  tx: StorageTransaction,
  task: UserTask,
): Promise<void> {
  await tx.put("user-tasks", task.id, {
    format: 1,
    task: JSON.stringify(task),
  });
}

export function actorSnapshot(
  actor: Pick<Account, "id" | "displayName">,
): Person {
  return { id: actor.id, displayName: actor.displayName };
}

export function taskActor(actor: Account): TaskActor {
  return {
    ...actorSnapshot(actor),
    roles: actor.roles,
    administrator: actor.permissions.includes("admin"),
  };
}

export async function recordEvent(
  tx: StorageTransaction,
  task: UserTask,
  event: EventContent,
): Promise<UserTask> {
  const at = new Date().toISOString();
  const persisted: UserTask = {
    ...task,
    history: [
      ...task.history,
      { ...event, at, sequence: task.history.length + 1 },
    ],
  };
  if (event.origin === "user") {
    await retainUserReference(tx, event.actor.id);
    await tx.put(
      `instance-participants:${task.instanceId}`,
      event.actor.id,
      true,
    );
  }
  if (event.origin === "system" && event.causedBy !== undefined)
    await retainUserReference(tx, event.causedBy.id);
  if (event.recipient !== undefined)
    await retainUserReference(tx, event.recipient.id);
  await saveTask(tx, persisted);
  return persisted;
}

export async function ensureUserTask(
  tx: StorageTransaction,
  spec: NewTask,
  inputs: WireData,
  datasetVersion: number | undefined,
  recipient?: Person,
): Promise<UserTask> {
  const key = `${spec.instanceId}:${spec.activityId}`;
  const existingId = await tx.get("user-task-activations", key);
  if (typeof existingId === "string") {
    const existing = await getTask(tx, existingId);
    if (existing === undefined) throw new Error("Missing task for activation");
    return existing;
  }

  const id = randomUUID();
  const attempt: TaskAttempt = {
    id: randomUUID(),
    taskId: id,
    versionId: spec.versionId,
    inputs,
    state: "current",
    ...(datasetVersion === undefined ? {} : { datasetVersion }),
  };
  if (spec.role !== undefined) await retainRoleReference(tx, spec.role.key);
  await tx.put("user-task-activations", key, id);
  return recordEvent(
    tx,
    {
      ...spec,
      id,
      assignmentKind: recipient === undefined ? "role" : "personal",
      ...(spec.role === undefined ? {} : { roleKey: spec.role.key }),
      ...(recipient === undefined
        ? {}
        : { recipientId: recipient.id, assignee: recipient }),
      state: "open",
      createdAt: new Date().toISOString(),
      attempts: [attempt],
      history: [],
    },
    {
      origin: "system",
      event: "created",
      attemptId: attempt.id,
      ...(recipient === undefined ? {} : { recipient }),
    },
  );
}

export async function releaseClaims(
  tx: StorageTransaction,
  userId: string,
  causedBy: Person,
  reason: "role_revoked" | "user_deactivated",
  lostRoles?: ReadonlySet<string>,
): Promise<void> {
  for (const task of await listTasks(tx)) {
    if (
      task.state !== "open" ||
      task.recipientId !== undefined ||
      task.assignee?.id !== userId ||
      (lostRoles !== undefined &&
        (task.role === undefined || !lostRoles.has(task.role.key)))
    )
      continue;
    const { assignee: _assignment, ...released } = task;
    await recordEvent(tx, released, {
      event: "released",
      origin: "system",
      reason,
      causedBy,
    });
  }
}
