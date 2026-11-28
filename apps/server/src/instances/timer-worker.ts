import { MAX_UTC_TIMESTAMP_MS } from "@getriebe/process-values";
import { Cause, Clock, Effect, Option, Queue } from "effect";
import type { StoredTimer } from "../persistence/timers.ts";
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
import { compileVersion, driveInstance } from "./execution.ts";
import { saveProcessInstance } from "./repository.ts";

const batchSize = 32;
const maxRecheckMs = 1_000;

const loadActivation = Effect.fn("Timers.loadActivation")(function* (
  tx: StorageTransaction,
  timer: StoredTimer,
) {
  const task = yield* getTask(tx, timer.taskId);
  if (
    task === undefined ||
    task.instanceId !== timer.instanceId ||
    task.activityId !== timer.activityId ||
    task.dueAt !== new Date(timer.dueAt).toISOString()
  )
    return yield* Effect.die(
      new TypeError("Timer index disagrees with the stored task"),
    );
  if (task.state !== "open") return;
  const { instance: record, version } = yield* executionContext(tx, task);
  const workflow = compileVersion(version);
  const instance = workflow.restore(record.workflowSnapshot);
  if (instance.status !== "running") return;
  const active = instance.activities.find(({ id }) => id === timer.activityId);
  if (active?.dueAt !== timer.dueAt)
    return yield* Effect.die(
      new TypeError("Timer index disagrees with the workflow activation"),
    );
  return { task, record, version, workflow, instance };
});

function matchesTimer(
  current: StoredTimer | undefined,
  candidate: StoredTimer,
): current is StoredTimer {
  return (
    current?.taskId === candidate.taskId && current.dueAt === candidate.dueAt
  );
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
    yield* tx.timers.remove(timer.instanceId, timer.activityId);
    return "ignored" as const;
  }
  const { task, record, version, workflow, instance } = loaded;
  const now = yield* Clock.currentTimeMillis;
  const fired = workflow.fireDueTimer(instance, now, timer.activityId);
  if (fired.status === "ignored") return "ignored" as const;

  const transition = { kind: "user-task", id: task.id } as const;
  const progressed = yield* driveInstance(
    tx,
    { ...record, workflowSnapshot: fired.instance.snapshot() },
    version,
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

  if (fired.status === "fired") {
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
  yield* saveProcessInstance(tx, progressed);
  yield* clearAssignmentIssue(tx, record.id, transition);
  yield* tx.timers.remove(record.id, timer.activityId);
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
      yield* Effect.logWarning("User Task timer could not progress", {
        taskId: timer.taskId,
        result,
      });
      return false;
    }
    return true;
  });

  function logFailure<E extends { readonly _tag: string }>(
    cause: Cause.Cause<E>,
    taskId?: string,
  ) {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
    return Effect.logWarning("User Task timer processing failed", {
      taskId,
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
            logFailure(cause, timer.taskId).pipe(Effect.as(false)),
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
