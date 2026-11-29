import type { BpmnCapability } from "@getriebe/bpmn";
import type { MessageType } from "@getriebe/process-values";
import { ValueError } from "@getriebe/process-values";
import { Clock, Data, Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import { retainUserReference } from "../auth/references.ts";
import {
  type StoredModelVersion,
  selectStartableVersion,
} from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import {
  driveInstance,
  InvalidStartData,
  initializeInstance,
  loadModelExecution,
} from "./execution.ts";
import { saveProcessInstance } from "./repository.ts";

export class ProcessStartForbidden extends Data.TaggedError(
  "ProcessStartForbidden",
) {}

export const startProcessInstance = Effect.fn("Instances.start")(function* (
  tx: StorageTransaction,
  actor: Account,
  requested: {
    readonly modelId: string;
    readonly versionId?: string;
    readonly data: unknown;
  },
  capabilities: ReadonlySet<BpmnCapability>,
) {
  if (!actor.permissions.includes("process_start"))
    return yield* new ProcessStartForbidden();

  const version = yield* selectStartableVersion(
    tx,
    requested.modelId,
    requested.versionId,
    capabilities,
  );
  return yield* persistStartedInstance(tx, actor, version, requested.data);
});

export const persistStartedInstance = Effect.fn("Instances.persistStarted")(
  function* (
    tx: StorageTransaction,
    actor: Account,
    version: StoredModelVersion,
    data: unknown,
    message?: MessageType,
  ) {
    const startedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const { workflow } = yield* loadModelExecution(tx, version);
    const started = yield* Effect.try({
      try: () =>
        initializeInstance(
          version,
          actor.id,
          data,
          startedAt,
          workflow,
          message,
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        cause instanceof InvalidStartData
          ? Effect.fail(cause)
          : cause instanceof ValueError
            ? Effect.fail(new InvalidStartData({ reason: cause.message }))
            : Effect.die(cause),
      ),
    );
    const progressed = yield* driveInstance(tx, started, version);
    const invalidRound = progressed.issues.find(({ type }) =>
      type.endsWith("/invalid-multi-instance-input"),
    );
    if (invalidRound !== undefined)
      return yield* new InvalidStartData({
        ...(invalidRound.detail === undefined
          ? {}
          : { reason: invalidRound.detail }),
        ...(invalidRound.bpmnElementId === undefined
          ? {}
          : { elementId: invalidRound.bpmnElementId }),
      });
    yield* saveProcessInstance(tx, progressed);
    yield* retainUserReference(tx, actor.id);
    return progressed;
  },
);
