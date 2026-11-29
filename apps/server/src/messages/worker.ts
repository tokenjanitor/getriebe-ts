import { decodeMessagePayload, messageTypeKey } from "@getriebe/process-values";
import { Data, Effect } from "effect";
import { driveInstance, loadModelExecution } from "../instances/execution.ts";
import {
  getProcessInstance,
  saveProcessInstance,
} from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import type {
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import {
  type MessageAdapter,
  messageFieldsMatch,
  type OutgoingMessage,
  type TransportDecision,
} from "./adapter.ts";
import {
  type Dispatch,
  getDispatch,
  listDispatches,
  transitionDispatch,
} from "./dispatch.ts";

export class DispatchTransitionRejected extends Data.TaggedError(
  "DispatchTransitionRejected",
) {}
export class DispatchNotFound extends Data.TaggedError("DispatchNotFound") {}

export function matchAdapter(
  adapters: ReadonlyMap<string, MessageAdapter>,
  dispatch: Dispatch,
) {
  return adapters.get(messageTypeKey(dispatch.message));
}

export function outgoingMessage(dispatch: Dispatch): OutgoingMessage {
  const { id, message, messageId, recipientAccountId } = dispatch;
  return { dispatchId: id, message, messageId, recipientAccountId };
}

const recoverInterrupted = Effect.fn("Messages.recoverInterrupted")(function* (
  tx: StorageTransaction,
) {
  for (const entry of yield* listDispatches(tx)) {
    if (entry.status === "submitting")
      yield* transitionDispatch(tx, entry, "unknown", {
        detail: "Transport acceptance could not be recovered",
      });
  }
});

const claimNext = Effect.fn("Messages.claimNext")(function* (
  tx: StorageTransaction,
) {
  const dispatches = yield* listDispatches(tx);
  const queued = dispatches
    .filter(({ status, closed }) => status === "queued" && !closed)
    .sort(
      (a, b) =>
        a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id),
    )[0];
  return queued === undefined
    ? undefined
    : yield* transitionDispatch(tx, queued, "submitting");
});

export const retryDispatch = Effect.fn("Messages.retryDispatch")(function* (
  tx: StorageTransaction,
  id: string,
  actorId: string,
) {
  const entry = yield* getDispatch(tx, id);
  if (entry === undefined) return yield* new DispatchNotFound();
  if (entry.status !== "failed" || entry.closed)
    return yield* new DispatchTransitionRejected();
  return yield* transitionDispatch(tx, entry, "queued", { actorId });
});

export const finishDispatch = Effect.fn("Messages.finishDispatch")(function* (
  tx: StorageTransaction,
  dispatch: Dispatch,
  decision: TransportDecision,
  expected: "submitting" | "unknown",
  actorId?: string,
) {
  const entry = yield* getDispatch(tx, dispatch.id);
  if (entry === undefined) return yield* new DispatchNotFound();
  if (
    entry.status !== expected ||
    entry.attempt !== dispatch.attempt ||
    entry.closed
  )
    return yield* new DispatchTransitionRejected();
  if (decision.status === "failed")
    return yield* transitionDispatch(tx, entry, "failed", {
      detail: decision.reason.slice(0, 1024),
    });
  if (
    decision.status === "unknown" ||
    decision.reference.trim() === "" ||
    decision.reference.length > 1024
  )
    return yield* transitionDispatch(tx, entry, "unknown", {
      detail: "Transport acceptance could not be established",
    });

  const instance = yield* getProcessInstance(tx, entry.instanceId);
  const version = yield* getModelVersion(tx, entry.versionId);
  if (instance === undefined || version === undefined)
    throw new TypeError("Dispatch has no bound process instance");
  const { workflow } = yield* loadModelExecution(tx, version);
  const execution = workflow.restore(instance.workflowSnapshot);
  if (
    !execution.activities.some(
      ({ id, kind }) => id === entry.activityId && kind === "sendTask",
    )
  )
    return yield* new DispatchTransitionRejected();
  yield* transitionDispatch(tx, entry, "accepted", {
    acceptance: decision.reference,
    ...(actorId === undefined ? {} : { actorId }),
  });
  const completion = workflow.completeActivity(execution, entry.activityId);
  const progressed = yield* driveInstance(
    tx,
    { ...instance, workflowSnapshot: completion.instance.snapshot() },
    version,
  );
  yield* saveProcessInstance(tx, progressed);
  const settled = yield* getDispatch(tx, entry.id);
  if (settled === undefined)
    throw new TypeError("Accepted dispatch is missing");
  return settled;
});

export const makeMessageWorker = Effect.fn("Messages.makeWorker")(function* (
  transactions: TransactionService,
  adapters: ReadonlyMap<string, MessageAdapter>,
  wakeDependents: Effect.Effect<void>,
) {
  yield* transactions.run(recoverInterrupted);
  let unsettled: Dispatch | undefined;
  const cycle = Effect.gen(function* () {
    const previous = unsettled;
    if (previous !== undefined) {
      yield* transactions.run((tx) =>
        Effect.gen(function* () {
          const current = yield* getDispatch(tx, previous.id);
          if (
            current?.status === "submitting" &&
            current.attempt === previous.attempt
          )
            yield* transitionDispatch(tx, current, "unknown", {
              detail: "Transport acceptance could not be recovered",
            });
        }),
      );
      unsettled = undefined;
      yield* wakeDependents;
    }
    let proposed: Dispatch | undefined;
    const dispatch = yield* transactions
      .run((tx) =>
        claimNext(tx).pipe(
          Effect.tap((entry) =>
            Effect.sync(() => {
              proposed = entry;
            }),
          ),
        ),
      )
      .pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error._tag === "CommitUnknown") unsettled = proposed;
          }),
        ),
      );
    if (dispatch === undefined) return;
    unsettled = dispatch;
    const adapter = matchAdapter(adapters, dispatch);
    const decision: TransportDecision =
      adapter === undefined ||
      !messageFieldsMatch(dispatch.fields, adapter.message.fields)
        ? { status: "failed", reason: "The published adapter is unavailable" }
        : yield* Effect.sync(() =>
            decodeMessagePayload(adapter.message, dispatch.payload),
          ).pipe(
            Effect.flatMap((payload) =>
              adapter.submit(outgoingMessage(dispatch), payload),
            ),
            Effect.timeoutOrElse({
              duration: "30 seconds",
              orElse: () => Effect.succeed({ status: "unknown" } as const),
            }),
            Effect.catchCause(() =>
              Effect.succeed({ status: "unknown" } as const),
            ),
          );
    yield* transactions
      .run((tx) => finishDispatch(tx, dispatch, decision, "submitting"))
      .pipe(
        Effect.retry({
          times: 3,
          while: (error) => "_tag" in error && error._tag === "StorageConflict",
        }),
      );
    unsettled = undefined;
    yield* wakeDependents;
  });
  yield* cycle.pipe(
    Effect.catchCause(() => Effect.void),
    Effect.andThen(Effect.sleep("100 millis")),
    Effect.forever,
    Effect.forkScoped,
  );
});
