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

interface TimerKey {
  readonly instanceId: string;
  readonly activityId: string;
  readonly dueAt: number;
}

export interface StoredTaskTimer extends TimerKey {
  readonly kind?: "user-task";
  readonly taskId: string;
}

export interface StoredIntermediateTimer extends TimerKey {
  readonly kind: "intermediate";
  readonly taskId?: never;
  readonly scopeExecutionId?: string;
}

export type StoredTimer = StoredTaskTimer | StoredIntermediateTimer;

export interface TimerTable {
  insert(timer: StoredTaskTimer): Effect.Effect<void, StorageFailure>;
  get(
    instanceId: string,
    activityId: string,
  ): Effect.Effect<StoredTimer | undefined, StorageFailure>;
  ensureIntermediate(
    timer: StoredIntermediateTimer,
  ): Effect.Effect<void, StorageFailure>;
  removeIntermediate(
    instanceId: string,
    activityId: string,
  ): Effect.Effect<void, StorageFailure>;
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

export const createIntermediateTimers = `CREATE TABLE IF NOT EXISTS getriebe_intermediate_timer (
  instance_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  scope_execution_id TEXT,
  due_at BIGINT NOT NULL,
  PRIMARY KEY (instance_id, activity_id)
)`;

export const createIntermediateDueIndex = `CREATE INDEX IF NOT EXISTS getriebe_intermediate_timer_due
  ON getriebe_intermediate_timer (due_at, instance_id, activity_id)`;

const timerRows = `SELECT instance_id, activity_id, task_id, NULL AS scope_execution_id, due_at
  FROM getriebe_user_task_timer
  UNION ALL
  SELECT instance_id, activity_id, NULL AS task_id, scope_execution_id, due_at
  FROM getriebe_intermediate_timer`;
const selectTimers = `SELECT instance_id, activity_id, task_id, scope_execution_id,
  CAST(timers.due_at AS TEXT) AS due_at FROM (${timerRows}) AS timers`;

export const verifyTimerTable = `${selectTimers} WHERE 1 = 0`;

function readTimer(row: Readonly<Record<string, unknown>>): StoredTimer {
  const { instance_id, activity_id, task_id, scope_execution_id, due_at } = row;
  const dueAt =
    typeof due_at === "string" && /^-?\d+$/u.test(due_at)
      ? Number(due_at)
      : Number.NaN;
  if (
    typeof instance_id !== "string" ||
    typeof activity_id !== "string" ||
    (task_id !== null && typeof task_id !== "string") ||
    (scope_execution_id !== null && typeof scope_execution_id !== "string") ||
    !Number.isSafeInteger(dueAt) ||
    dueAt < MIN_UTC_TIMESTAMP_MS ||
    dueAt > MAX_UTC_TIMESTAMP_MS
  )
    throw new PersistenceError("storage", "Invalid stored workflow timer");
  const key = { instanceId: instance_id, activityId: activity_id, dueAt };
  return task_id === null
    ? {
        ...key,
        kind: "intermediate",
        ...(scope_execution_id === null
          ? {}
          : { scopeExecutionId: scope_execution_id }),
      }
    : { ...key, taskId: task_id };
}

export function timerTable(query: Query): TimerTable {
  return {
    insert: ({ instanceId, activityId, taskId, dueAt }) =>
      query(
        `INSERT INTO getriebe_user_task_timer (instance_id, activity_id, task_id, due_at)
       VALUES ($1, $2, $3, $4)`,
        [instanceId, activityId, taskId, String(dueAt)],
      ).pipe(Effect.asVoid),
    ensureIntermediate: ({ instanceId, activityId, scopeExecutionId, dueAt }) =>
      query(
        `INSERT INTO getriebe_intermediate_timer (instance_id, activity_id, scope_execution_id, due_at)
         VALUES ($1, $2, NULLIF($3, ''), $4) ON CONFLICT (instance_id, activity_id) DO NOTHING`,
        [instanceId, activityId, scopeExecutionId ?? "", String(dueAt)],
      ).pipe(Effect.asVoid),
    removeIntermediate: (instanceId, activityId) =>
      query(
        "DELETE FROM getriebe_intermediate_timer WHERE instance_id = $1 AND activity_id = $2",
        [instanceId, activityId],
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
        `${selectTimers} WHERE timers.due_at <= $1
       ${after === undefined ? "" : "AND (timers.due_at, instance_id, activity_id) > ($3, $4, $5)"}
       ORDER BY timers.due_at, instance_id, activity_id LIMIT $2`,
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
