import { MAX_UTC_TIMESTAMP_MS } from "@getriebe/process-values";
import { splitCalledElementId } from "@getriebe/workflow";
import { Cause, Clock, Effect, Option, Queue } from "effect";
import { getModelVersion } from "../models/versions.ts";
import type { StoredTimer, TimerTable } from "../persistence/timers.ts";
import type {
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import { RecipientResolutionError } from "../worklist/recipient.ts";
import { getTask, recordEvent } from "../worklist/repository.ts";
import { executionContext } from "../worklist/service.ts";
import {
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "./assignment-issues.ts";
import { driveInstance, loadModelExecution } from "./execution.ts";
import { getProcessInstance, saveProcessInstance } from "./repository.ts";

const batchSize = 32;
const maxRecheckMs = 1_000;

const loadActivation = Effect.fn("Timers.loadActivation")(function* (
  tx: StorageTransaction,
  timer: StoredTimer,
) {
  if (timer.kind === "workflow") {
    const record = yield* getProcessInstance(tx, timer.instanceId);
    if (record === undefined || record.status !== "active") return;
    const version = yield* getModelVersion(tx, record.versionId);
    if (version === undefined)
      throw new TypeError("Timer model version is unavailable");
    const { workflow } = yield* loadModelExecution(tx, version);
    const instance = workflow.restore(record.workflowSnapshot);
    if (instance.status !== "running") return;
    const active = [
      ...instance.scopeTimers,
      ...instance.intermediateTimers,
    ].find(({ activityId }) => activityId === timer.activityId);
    if (active === undefined) return;
    if (
      active.dueAt !== timer.dueAt ||
      active.scopeExecutionId !== timer.scopeExecutionId
    )
      throw new TypeError(
        "Timer index disagrees with the workflow timer activation",
      );
    return {
      kind: "workflow",
      record,
      version,
      workflow,
      instance,
    } as const;
  }
  const task = yield* getTask(tx, timer.taskId);
  if (
    task === undefined ||
    task.instanceId !== timer.instanceId ||
    task.activityId !== timer.activityId
  )
    return yield* Effect.die(
      new TypeError("Timer index disagrees with the stored task"),
    );
  if (task.state !== "open") return;
  const { instance: record, rootVersion: version } = yield* executionContext(
    tx,
    task,
  );
  const { workflow } = yield* loadModelExecution(tx, version);
  const instance = workflow.restore(record.workflowSnapshot);
  if (instance.status !== "running") return;
  const active = instance.activities.find(({ id }) => id === timer.activityId);
  if (active === undefined) return;
  const dueAt = active.dueAt ?? active.reminderAt;
  if (dueAt === undefined) return;
  const deadline = instance.effectiveDueAt(active);
  if (
    dueAt !== timer.dueAt ||
    task.dueAt !==
      (deadline === undefined ? undefined : new Date(deadline).toISOString())
  )
    return yield* Effect.die(
      new TypeError("Timer index disagrees with the workflow activation"),
    );
  return {
    kind: "user-task",
    task,
    interrupting: active.reminderAt === undefined,
    record,
    version,
    workflow,
    instance,
  } as const;
});

function matchesTimer(
  current: StoredTimer | undefined,
  candidate: StoredTimer,
): current is StoredTimer {
  if (current === undefined || current.dueAt !== candidate.dueAt) return false;
  return candidate.kind === "workflow"
    ? current.kind === "workflow" &&
        current.scopeExecutionId === candidate.scopeExecutionId
    : current.kind !== "workflow" && current.taskId === candidate.taskId;
}

function removeTimer(table: TimerTable, timer: StoredTimer) {
  return timer.kind === "workflow"
    ? table.removeWorkflow(timer.instanceId, timer.activityId)
    : table.remove(timer.instanceId, timer.activityId);
}

export const processTimer = Effect.fn("Timers.process")(function* (
  tx: StorageTransaction,
  candidate: StoredTimer,
) {
  if (tx.timers === undefined) return "ignored" as const;
  const timer = yield* tx.timers.get(
    candidate.instanceId,
    candidate.activityId,
  );
  if (!matchesTimer(timer, candidate)) return "ignored" as const;
  const loaded = yield* loadActivation(tx, timer);
  if (loaded === undefined) {
    yield* removeTimer(tx.timers, timer);
    return "ignored" as const;
  }
  const { record, version, workflow, instance } = loaded;
  const now = yield* Clock.currentTimeMillis;
  const fired = workflow.fireDueTimer(instance, now, timer.activityId);
  if (fired.status === "ignored") return "ignored" as const;

  const transition =
    loaded.kind === "user-task"
      ? ({ kind: "user-task", id: loaded.task.id } as const)
      : ({ kind: "workflow-timer", id: timer.activityId } as const);
  const progressed = yield* driveInstance(
    tx,
    { ...record, workflowSnapshot: fired.instance.snapshot() },
    version,
    fired.status === "fired" ? fired.termination : undefined,
    fired.status === "fired" &&
      fired.termination === undefined &&
      loaded.kind === "workflow"
      ? instance.activities.find(
          ({ id, kind }) => id === timer.activityId && kind === "messageCatch",
        )
      : undefined,
  ).pipe(
    Effect.catchIf(
      (error) => error instanceof RecipientResolutionError,
      (error) =>
        recordAssignmentIssue(
          tx,
          record.id,
          transition,
          error.bpmnElementId,
        ).pipe(Effect.as(undefined)),
    ),
  );
  if (progressed === undefined) return "blocked" as const;

  if (
    fired.status === "fired" &&
    loaded.kind === "user-task" &&
    loaded.interrupting &&
    fired.termination === undefined
  ) {
    const { task } = loaded;
    const at = new Date(now).toISOString();
    const attempt = task.attempts.find(({ state }) => state === "current");
    const { conflictedAttemptId: _old, ...withdrawn } = task;
    yield* recordEvent(
      tx,
      {
        ...withdrawn,
        state: "withdrawn",
        attempts: task.attempts.map((previous) =>
          previous.state === "current"
            ? { ...previous, state: "withdrawn" }
            : previous,
        ),
      },
      {
        event: "withdrawn",
        origin: "system",
        taskId: task.id,
        activityId: timer.activityId,
        boundaryEventId: fired.executedNodeId,
        dueAt: new Date(timer.dueAt).toISOString(),
        ...(attempt === undefined ? {} : { attemptId: attempt.id }),
      },
      at,
    );
  }
  const reminder =
    fired.status === "fired" &&
    fired.termination === undefined &&
    loaded.kind === "user-task" &&
    !loaded.interrupting
      ? {
          bpmnElementId:
            splitCalledElementId(fired.executedNodeId)?.elementId ??
            fired.executedNodeId,
          activityId: timer.activityId,
          versionId: loaded.task.versionId,
          dueAt: new Date(timer.dueAt).toISOString(),
          firedAt: new Date(now).toISOString(),
          ...(loaded.task.scopePath === undefined
            ? {}
            : { scopePath: loaded.task.scopePath }),
        }
      : undefined;
  yield* saveProcessInstance(
    tx,
    reminder === undefined
      ? progressed
      : {
          ...progressed,
          reminderHistory: [...(progressed.reminderHistory ?? []), reminder],
        },
  );
  yield* clearAssignmentIssue(tx, record.id, transition);
  yield* removeTimer(tx.timers, timer);
  return fired.status;
});

export const makeTimerWorker = Effect.fn("Timers.worker")(function* (
  transactions: TransactionService,
  wakeServices: Effect.Effect<void>,
) {
  const pending = yield* Queue.sliding<void>(1);
  const wake = Queue.offer(pending, undefined).pipe(Effect.asVoid);

  const runCandidate = Effect.fn("Timers.runCandidate")(function* (
    timer: StoredTimer,
  ) {
    const result = yield* transactions
      .run((tx) => processTimer(tx, timer))
      .pipe(
        Effect.catchTag("CommitUnknown", () =>
          transactions.run((tx) =>
            Effect.gen(function* () {
              const current = yield* loadActivation(tx, timer);
              const indexed = yield* tx.timers?.get(
                timer.instanceId,
                timer.activityId,
              ) ?? Effect.succeed(undefined);
              if (current === undefined) return "settled" as const;
              if (!matchesTimer(indexed, timer))
                return yield* Effect.die(
                  new TypeError("Active timer is missing from the timer index"),
                );
              return "retry" as const;
            }),
          ),
        ),
      );
    if (result === "fired" || result === "settled") yield* wakeServices;
    if (result === "blocked" || result === "retry" || result === "failed") {
      yield* Effect.logWarning("Timer could not progress", {
        activityId: timer.activityId,
        result,
      });
      return false;
    }
    return true;
  });

  function logFailure<E extends { readonly _tag: string }>(
    cause: Cause.Cause<E>,
    activityId?: string,
  ) {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
    return Effect.logWarning("Timer processing failed", {
      activityId,
      kind: failure?._tag ?? "defect",
    });
  }

  const sweep = Effect.gen(function* () {
    let after: StoredTimer | undefined;
    let failed = false;
    const through = yield* Clock.currentTimeMillis;
    while (true) {
      const batch = yield* transactions.run(
        (tx) =>
          tx.timers?.list(through, batchSize, after) ?? Effect.succeed([]),
      );
      for (const timer of batch) {
        const processed = yield* runCandidate(timer).pipe(
          Effect.catchCause((cause) =>
            logFailure(cause, timer.activityId).pipe(Effect.as(false)),
          ),
        );
        failed ||= !processed;
      }
      after = batch.at(-1);
      if (batch.length < batchSize) break;
    }
    if (failed) return maxRecheckMs;
    const next = yield* transactions.run(
      (tx) => tx.timers?.list(MAX_UTC_TIMESTAMP_MS, 1) ?? Effect.succeed([]),
    );
    const now = yield* Clock.currentTimeMillis;
    const dueAt = next[0]?.dueAt;
    return dueAt === undefined
      ? maxRecheckMs
      : Math.max(0, Math.min(maxRecheckMs, dueAt - now));
  });

  yield* Effect.forkScoped(
    Effect.gen(function* () {
      while (true) {
        const wait = yield* sweep.pipe(
          Effect.catchCause((cause) =>
            logFailure(cause).pipe(Effect.as(maxRecheckMs)),
          ),
        );
        if (wait > 0)
          yield* Effect.raceFirst(Queue.take(pending), Effect.sleep(wait));
      }
    }),
  );
  return { wake };
});
