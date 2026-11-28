import { PersistenceError } from "@getriebe/persistence";
import {
  MAX_UTC_TIMESTAMP_MS,
  MIN_UTC_TIMESTAMP_MS,
} from "@getriebe/process-values";
import { Effect } from "effect";
import {
  type Query,
  type StorageFailure,
  storageFormatEffect,
} from "./transactions.ts";

export interface StoredTimer {
  readonly instanceId: string;
  readonly activityId: string;
  readonly taskId: string;
  readonly dueAt: number;
}

export interface TimerTable {
  insert(timer: StoredTimer): Effect.Effect<void, StorageFailure>;
  get(
    instanceId: string,
    activityId: string,
  ): Effect.Effect<StoredTimer | undefined, StorageFailure>;
  remove(
    instanceId: string,
    activityId: string,
  ): Effect.Effect<void, StorageFailure>;
  list(
    through: number,
    limit: number,
    after?: StoredTimer,
  ): Effect.Effect<readonly StoredTimer[], StorageFailure>;
}

export const createTimerTable = `CREATE TABLE getriebe_user_task_timer (
  instance_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  due_at BIGINT NOT NULL,
  PRIMARY KEY (instance_id, activity_id)
)`;

export const createDueIndex = `CREATE INDEX getriebe_user_task_timer_due
  ON getriebe_user_task_timer (due_at, instance_id, activity_id)`;

const selectTimers = `SELECT instance_id, activity_id, task_id,
  CAST(due_at AS TEXT) AS due_at FROM getriebe_user_task_timer`;

export const verifyTimerTable = `${selectTimers} WHERE 1 = 0`;

function readTimer(row: Readonly<Record<string, unknown>>): StoredTimer {
  const { instance_id, activity_id, task_id, due_at } = row;
  const dueAt =
    typeof due_at === "string" && /^-?\d+$/u.test(due_at)
      ? Number(due_at)
      : Number.NaN;
  if (
    typeof instance_id !== "string" ||
    typeof activity_id !== "string" ||
    typeof task_id !== "string" ||
    !Number.isSafeInteger(dueAt) ||
    dueAt < MIN_UTC_TIMESTAMP_MS ||
    dueAt > MAX_UTC_TIMESTAMP_MS
  )
    throw new PersistenceError("storage", "Invalid stored User Task timer");
  return {
    instanceId: instance_id,
    activityId: activity_id,
    taskId: task_id,
    dueAt,
  };
}

export function timerTable(query: Query): TimerTable {
  return {
    insert: ({ instanceId, activityId, taskId, dueAt }) =>
      query(
        `INSERT INTO getriebe_user_task_timer (instance_id, activity_id, task_id, due_at)
       VALUES ($1, $2, $3, $4)`,
        [instanceId, activityId, taskId, String(dueAt)],
      ).pipe(Effect.asVoid),
    get: (instanceId, activityId) =>
      query(`${selectTimers} WHERE instance_id = $1 AND activity_id = $2`, [
        instanceId,
        activityId,
      ]).pipe(
        Effect.flatMap(({ rows }) =>
          storageFormatEffect(() =>
            rows[0] === undefined ? undefined : readTimer(rows[0]),
          ),
        ),
      ),
    remove: (instanceId, activityId) =>
      query(
        "DELETE FROM getriebe_user_task_timer WHERE instance_id = $1 AND activity_id = $2",
        [instanceId, activityId],
      ).pipe(Effect.asVoid),
    list: (through, limit, after) =>
      query(
        `${selectTimers} WHERE due_at <= $1
       ${after === undefined ? "" : "AND (due_at, instance_id, activity_id) > ($3, $4, $5)"}
       ORDER BY due_at, instance_id, activity_id LIMIT $2`,
        [
          String(through),
          String(limit),
          ...(after === undefined
            ? []
            : [String(after.dueAt), after.instanceId, after.activityId]),
        ],
      ).pipe(
        Effect.flatMap(({ rows }) =>
          storageFormatEffect(() => rows.map(readTimer)),
        ),
      ),
  };
}
