import { randomUUID } from "node:crypto";
import type { BpmnDataOutput } from "@getriebe/bpmn";
import type { JsonValue } from "@getriebe/persistence";
import type { Person, TaskActor, TaskAssignment } from "@getriebe/resource";
import { Clock, Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import {
  retainRoleReference,
  retainUserReference,
} from "../auth/references.ts";
import type { InstanceData, SubProcessPath } from "../instances/repository.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";

export type WireData = InstanceData;

export interface RoleSnapshot {
  readonly key: string;
  readonly name: string;
}

export interface TaskAttempt {
  readonly id: string;
  readonly taskId: string;
  readonly versionId: string;
  readonly inputs: WireData;
  readonly state: "current" | "completed" | "superseded" | "withdrawn";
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
    | "withdrawn"
    | "data_conflict"
    | "attempt_started";
  readonly reason?:
    | "manual"
    | "role_revoked"
    | "user_deactivated"
    | "completion_condition";
  readonly triggerActivityId?: string;
  readonly recipient?: Person;
  readonly attemptId?: string;
  readonly result?: WireData;
  readonly dueAt?: string;
  readonly activityId?: string;
  readonly taskId?: string;
  readonly boundaryEventId?: string;
  readonly terminateEventId?: string;
  readonly errorEventId?: string;
  readonly scopePath?: SubProcessPath;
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
  readonly scopePath?: SubProcessPath;
  readonly role?: RoleSnapshot;
  readonly createdAt: string;
  readonly dueAt?: string;
  readonly multiInstance?: {
    readonly roundId: string;
    readonly index: number;
    readonly item: string;
  };
  readonly roundInput?: readonly string[];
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

export const getTask = Effect.fn("Worklist.getTask")(function* (
  tx: StorageTransaction,
  id: string,
) {
  const entry = yield* tx.get("user-tasks", id);
  return entry === undefined ? undefined : decodeTask(entry, id);
});

export const listTasks = Effect.fn("Worklist.listTasks")(function* (
  tx: StorageTransaction,
) {
  return (yield* tx.list("user-tasks")).map(({ value, id }) =>
    decodeTask(value, id),
  );
});

export const saveTask = Effect.fn("Worklist.saveTask")(function* (
  tx: StorageTransaction,
  task: UserTask,
) {
  yield* tx.put("user-tasks", task.id, {
    format: 1,
    task: JSON.stringify(task),
  });
});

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

export const recordEvent = Effect.fn("Worklist.recordEvent")(function* (
  tx: StorageTransaction,
  task: UserTask,
  event: EventContent,
  observedAt?: string,
) {
  const at =
    observedAt ?? new Date(yield* Clock.currentTimeMillis).toISOString();
  const persisted: UserTask = {
    ...task,
    history: [
      ...task.history,
      {
        ...event,
        at,
        sequence: task.history.length + 1,
        ...(task.scopePath === undefined ? {} : { scopePath: task.scopePath }),
      },
    ],
  };
  if (event.origin === "user") {
    yield* retainUserReference(tx, event.actor.id);
    yield* tx.put(
      `instance-participants:${task.instanceId}`,
      event.actor.id,
      true,
    );
  }
  if (event.origin === "system" && event.causedBy !== undefined)
    yield* retainUserReference(tx, event.causedBy.id);
  if (event.recipient !== undefined)
    yield* retainUserReference(tx, event.recipient.id);
  yield* saveTask(tx, persisted);
  return persisted;
});

export const ensureUserTask = Effect.fn("Worklist.ensureUserTask")(function* (
  tx: StorageTransaction,
  spec: NewTask,
  inputs: WireData,
  datasetVersion: number | undefined,
  recipient?: Person,
) {
  const key = `${spec.instanceId}:${spec.activityId}`;
  const existingId = yield* tx.get("user-task-activations", key);
  if (typeof existingId === "string") {
    const existing = yield* getTask(tx, existingId);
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
  if (spec.role !== undefined) yield* retainRoleReference(tx, spec.role.key);
  yield* tx.put("user-task-activations", key, id);
  return yield* recordEvent(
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
      createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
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
});

export const releaseClaims = Effect.fn("Worklist.releaseClaims")(function* (
  tx: StorageTransaction,
  userId: string,
  causedBy: Person,
  reason: "role_revoked" | "user_deactivated",
  lostRoles?: ReadonlySet<string>,
) {
  for (const task of yield* listTasks(tx)) {
    if (
      task.state !== "open" ||
      task.recipientId !== undefined ||
      task.assignee?.id !== userId ||
      (lostRoles !== undefined &&
        (task.role === undefined || !lostRoles.has(task.role.key)))
    )
      continue;
    const { assignee: _assignment, ...released } = task;
    yield* recordEvent(tx, released, {
      event: "released",
      origin: "system",
      reason,
      causedBy,
    });
  }
});
