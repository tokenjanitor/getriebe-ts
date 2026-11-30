import {
  decodeProcessData,
  encodeProcessValue,
} from "@getriebe/process-values";
import {
  Cause,
  Clock,
  Effect,
  Fiber,
  FiberSet,
  Option,
  Queue,
  Ref,
  Scope,
} from "effect";
import {
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "../instances/assignment-issues.ts";
import {
  applyResult,
  captureDataVersion,
  validateResult,
} from "../instances/data.ts";
import { driveInstance, loadModelExecution } from "../instances/execution.ts";
import {
  getProcessInstance,
  type InstanceData,
  saveProcessInstance,
} from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import type {
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import { RecipientResolutionError } from "../worklist/recipient.ts";
import {
  type ConnectorFailure,
  checkConnector,
  type ServiceConnector,
} from "./connectors.ts";
import { matchesPorts, ServiceFault, type ServiceHandler } from "./handlers.ts";
import {
  conflict,
  currentAttempt,
  ended,
  getServiceExecution,
  listServiceExecutions,
  replaceCurrentAttempt,
  type ServiceAttempt,
  type ServiceDiagnostic,
  type ServiceExecution,
  unknownOutcome,
} from "./repository.ts";

interface Work {
  readonly execution: ServiceExecution;
  readonly attempt: ServiceAttempt;
}

type Outcome =
  | { readonly status: "succeeded"; readonly result: InstanceData }
  | { readonly status: "faulted"; readonly code: string }
  | AttemptProblem;

interface AttemptProblem {
  readonly status: "failed" | "unknown";
  readonly diagnostic: ServiceDiagnostic;
}

const handlerFailure = {
  severity: "error",
  code: "service-handler-failed",
  message: "The service handler reported a technical failure",
} satisfies ServiceDiagnostic;
function connectorOutcome(failure: ConnectorFailure): AttemptProblem {
  const status = failure.unknownOutcome === true ? "unknown" : "failed";
  const suffix =
    status === "unknown" ? "; an external action may have occurred" : "";
  const messages = {
    connection: "The connector connection is unavailable",
    transport: "The connector request did not complete",
    http:
      Number.isInteger(failure.httpStatus) &&
      (failure.httpStatus ?? 0) >= 100 &&
      (failure.httpStatus ?? 0) <= 599
        ? `The connector received HTTP ${failure.httpStatus}`
        : "The connector received an unsuccessful HTTP status",
    response:
      "The connector response did not match the expected JSON and output types",
  };
  return {
    status,
    diagnostic: {
      severity: "error",
      code: `service-connector-${failure.reason}`,
      message: messages[failure.reason] + suffix,
    },
  };
}

const invalidResult = {
  severity: "error",
  code: "invalid-service-result",
  message: "Service handler result does not match the declared output ports",
} satisfies ServiceDiagnostic;
const undeclaredFault = {
  severity: "error",
  code: "undeclared-service-fault",
  message: "The Service Task Operation does not declare the reported fault",
} satisfies ServiceDiagnostic;
const missingHandler = {
  severity: "error",
  code: "service-handler-unavailable",
  message: "The registered handler no longer matches the model",
} satisfies ServiceDiagnostic;
const inactiveActivity = {
  severity: "error",
  code: "service-not-active",
  message: "The workflow no longer has this active service task",
} satisfies ServiceDiagnostic;
const storageConflict = {
  severity: "error",
  code: "service-storage-conflict",
  message:
    "The storage transaction rejected the service result due to a conflict",
} satisfies ServiceDiagnostic;

const workerCount = 4;
const shutdownGraceMs = 500;

interface RunnerDependencies {
  readonly transactions: TransactionService;
  readonly handlers: ReadonlyMap<string, ServiceHandler>;
  readonly connectors?: ReadonlyMap<string, ServiceConnector>;
  readonly reportError?: () => void;
}

export interface ServiceRunner {
  readonly wake: Effect.Effect<void>;
}

type Phase = "open" | "draining" | "stopping";

const timestamp = Clock.currentTimeMillis.pipe(
  Effect.map((time) => new Date(time).toISOString()),
);

const endAttempt = Effect.fn("ServiceWorker.endAttempt")(function* (
  tx: StorageTransaction,
  execution: ServiceExecution,
  attempt: ServiceAttempt,
  state: Parameters<typeof ended>[1],
  diagnostic: ServiceDiagnostic,
) {
  const time = yield* timestamp;
  yield* replaceCurrentAttempt(
    tx,
    execution,
    ended(attempt, state, diagnostic, time),
  );
});

export const makeServiceRunner = Effect.fn("ServiceWorker.make")(function* ({
  transactions,
  handlers,
  connectors = new Map<string, ServiceConnector>(),
  reportError,
}: RunnerDependencies) {
  const recoverInterrupted = transactions.run((tx) =>
    Effect.gen(function* () {
      for (const execution of yield* listServiceExecutions(tx)) {
        const attempt = currentAttempt(execution);
        if (attempt.state === "running")
          yield* endAttempt(tx, execution, attempt, "unknown", unknownOutcome);
      }
    }),
  );
  yield* recoverInterrupted;

  const workerScope = yield* Effect.acquireRelease(
    Scope.make("sequential"),
    Scope.close,
  );
  const pending = yield* Queue.sliding<void>(1);
  const jobs = yield* Scope.provide(FiberSet.make<void, never>(), workerScope);
  const active = yield* Ref.make(0);
  const phase = yield* Ref.make<Phase>("open");
  const needsRecovery = yield* Ref.make(false);
  const signal = Queue.offer(pending, undefined).pipe(Effect.asVoid);
  const wake = Effect.gen(function* () {
    if ((yield* Ref.get(phase)) === "open") yield* signal;
  });

  const handleFailure = <E>(cause: Cause.Cause<E>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.andThen(
          Ref.set(needsRecovery, true),
          reportError
            ? Effect.sync(reportError)
            : Effect.logError("Service task state could not be saved"),
        );

  const mark = Effect.fn("ServiceWorker.mark")(
    (
      work: Work,
      state: "unknown" | "conflict" | "failed",
      diagnostic: ServiceDiagnostic,
    ) =>
      transactions.run((tx) =>
        Effect.gen(function* () {
          const current = yield* getServiceExecution(tx, work.execution.id);
          if (!current) return;
          const attempt = currentAttempt(current);
          if (attempt.id === work.attempt.id && attempt.state === "running")
            yield* endAttempt(tx, current, attempt, state, diagnostic);
        }),
      ),
  );

  const claim = Effect.fn("ServiceWorker.claim")(function* () {
    let work: Work | undefined;
    return yield* transactions
      .run((tx) =>
        Effect.gen(function* () {
          for (const execution of yield* listServiceExecutions(tx)) {
            const attempt = currentAttempt(execution);
            if (attempt.state !== "pending") continue;
            const process = yield* getProcessInstance(tx, execution.instanceId);
            if (process?.status !== "active") {
              yield* endAttempt(
                tx,
                execution,
                attempt,
                "unknown",
                unknownOutcome,
              );
              continue;
            }
            if (
              attempt.capturedVersion !== undefined &&
              attempt.capturedVersion !==
                captureDataVersion(
                  process,
                  execution.inputs,
                  execution.outputs,
                  execution.scopePath,
                )
            ) {
              yield* endAttempt(tx, execution, attempt, "conflict", conflict);
              continue;
            }
            const version = yield* getModelVersion(tx, process.versionId);
            if (!version)
              return yield* Effect.die(
                new TypeError("Service task model version is unavailable"),
              );
            const { workflow, findElement } = yield* loadModelExecution(
              tx,
              version,
            );
            const instance = workflow.restore(process.workflowSnapshot);
            if (
              instance.status !== "running" ||
              !instance.activities.some(
                ({ id, nodeId }) =>
                  id === execution.activityId &&
                  findElement(nodeId).version.id === execution.versionId,
              )
            ) {
              yield* endAttempt(
                tx,
                execution,
                attempt,
                "failed",
                inactiveActivity,
              );
              continue;
            }
            const claimed = {
              ...attempt,
              state: "running",
              startedAt: yield* timestamp,
            } as const;
            yield* replaceCurrentAttempt(tx, execution, claimed);
            work = { execution, attempt: claimed };
            return work;
          }
          return undefined;
        }),
      )
      .pipe(
        Effect.tapError((cause) =>
          work && cause._tag === "CommitUnknown"
            ? mark(work, "unknown", unknownOutcome).pipe(
                Effect.catchCause(handleFailure),
              )
            : Effect.void,
        ),
      );
  });
  const claimAvailable = claim().pipe(
    Effect.retry({
      times: 2,
      while: (cause) => cause._tag === "StorageConflict",
    }),
  );

  const invoke = Effect.fn("ServiceWorker.invoke")(function* (work: Work) {
    const { execution, attempt } = work;
    const binding = execution.connector;
    const resolved =
      binding === undefined
        ? undefined
        : checkConnector(connectors, binding, execution);
    if (resolved && "code" in resolved)
      return {
        status: "failed",
        diagnostic: { severity: "error", ...resolved },
      } satisfies Outcome;
    const handler =
      binding === undefined ? handlers.get(execution.handler) : undefined;
    const contract = resolved?.contract ?? handler;
    if (
      !contract ||
      !matchesPorts(contract.inputs, execution.inputs) ||
      !matchesPorts(contract.outputs, execution.outputs)
    )
      return { status: "failed", diagnostic: missingHandler } satisfies Outcome;
    const context = {
      instanceId: execution.instanceId,
      versionId: execution.versionId,
      executionId: execution.id,
      attemptId: attempt.id,
    };
    const failed = (diagnostic: ServiceDiagnostic) =>
      ({ status: "failed", diagnostic }) as const;
    return yield* Effect.try({
      try: () => decodeProcessData(contract.inputs, attempt.inputs),
      catch: () => failed(handlerFailure),
    }).pipe(
      Effect.flatMap((inputs) =>
        resolved && binding
          ? resolved.connector
              .invoke({ binding, contract, inputs, context })
              .pipe(Effect.mapError(connectorOutcome))
          : (handler
              ?.invoke(inputs, context)
              .pipe(Effect.mapError(() => failed(handlerFailure))) ??
            Effect.fail(failed(missingHandler))),
      ),
      Effect.flatMap((output): Effect.Effect<Outcome, AttemptProblem> => {
        if (output instanceof ServiceFault)
          return Effect.succeed({ status: "faulted", code: output.code });
        return Effect.try({
          try: () => {
            const wire = Object.fromEntries(
              Object.entries(output).map(([key, value]) => {
                if (
                  value === undefined ||
                  !Object.hasOwn(contract.outputs, key) ||
                  contract.outputs[key] !== value.kind
                )
                  throw new TypeError(
                    "Service output does not match its schema",
                  );
                // Reject malformed runtime values before converting a long to its string representation.
                if (value.kind === "long" && typeof value.value !== "bigint")
                  throw new TypeError("Long service output must be a bigint");
                return [key, encodeProcessValue(value)];
              }),
            );
            return {
              status: "succeeded",
              result: validateResult(execution.outputs, wire),
            } satisfies Outcome;
          },
          catch: () => failed(invalidResult),
        });
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.succeed(
              Cause.findErrorOption(cause).pipe(
                Option.getOrElse(() => failed(handlerFailure)),
              ),
            ),
      ),
    );
  });

  const settle = Effect.fn("ServiceWorker.settle")(
    (work: Work, outcome: Outcome) => {
      if ("diagnostic" in outcome)
        return mark(work, outcome.status, outcome.diagnostic);

      return transactions
        .run((tx) =>
          Effect.gen(function* () {
            const execution = yield* getServiceExecution(tx, work.execution.id);
            if (!execution) return;
            const attempt = currentAttempt(execution);
            if (attempt.id !== work.attempt.id || attempt.state !== "running")
              return;

            const process = yield* getProcessInstance(tx, execution.instanceId);
            const version =
              process === undefined
                ? undefined
                : yield* getModelVersion(tx, process.versionId);
            if (!process || !version || process.status !== "active") {
              yield* endAttempt(
                tx,
                execution,
                attempt,
                "unknown",
                unknownOutcome,
              );
              return;
            }
            const faulted = outcome.status === "faulted";
            const capturedVersion = faulted
              ? execution.inputs.length === 0
                ? undefined
                : (attempt.capturedInputVersion ?? attempt.capturedVersion)
              : attempt.capturedVersion;
            if (
              capturedVersion !== undefined &&
              capturedVersion !==
                captureDataVersion(
                  process,
                  execution.inputs,
                  faulted ? [] : execution.outputs,
                  execution.scopePath,
                )
            ) {
              yield* endAttempt(tx, execution, attempt, "conflict", conflict);
              return;
            }
            const { workflow, findElement } = yield* loadModelExecution(
              tx,
              version,
            );
            const before = workflow.restore(process.workflowSnapshot);
            const active = before.activities.find(
              ({ id }) => id === execution.activityId,
            );
            if (
              active === undefined ||
              findElement(active.nodeId).version.id !== execution.versionId ||
              active.scopeExecutionId !== execution.scopePath?.at(-1)?.id
            ) {
              yield* endAttempt(
                tx,
                execution,
                attempt,
                "failed",
                inactiveActivity,
              );
              return;
            }
            const { node } = findElement(active.nodeId);
            if (
              outcome.status === "faulted" &&
              (node?.kind !== "serviceTask" ||
                !node.operation?.errorCodes.includes(outcome.code))
            ) {
              yield* endAttempt(
                tx,
                execution,
                attempt,
                "failed",
                undeclaredFault,
              );
              return;
            }
            const next =
              outcome.status === "faulted"
                ? workflow.faultServiceActivity(before, active.id, outcome.code)
                : workflow.completeActivity(before, active.id);
            if (
              outcome.status === "faulted"
                ? next.modeledError === undefined
                : next.executedNodeId !== active.nodeId
            )
              return yield* Effect.die(
                new Error("Workflow did not accept the service result"),
              );

            const progressed = yield* driveInstance(
              tx,
              outcome.status === "faulted"
                ? { ...process, workflowSnapshot: next.instance.snapshot() }
                : applyResult(
                    process,
                    execution.outputs,
                    outcome.result,
                    workflow,
                    next.instance,
                    active.scopeExecutionId,
                  ),
              version,
              next.termination,
              undefined,
              next.modeledError === undefined
                ? undefined
                : {
                    error: next.modeledError,
                    activityId: active.id,
                    executionId: execution.id,
                    attemptId: attempt.id,
                    scopePath: execution.scopePath,
                  },
            ).pipe(
              Effect.catchIf(
                (error) => error instanceof RecipientResolutionError,
                (error) =>
                  Effect.gen(function* () {
                    yield* recordAssignmentIssue(
                      tx,
                      process.id,
                      { kind: "service-task", id: execution.id },
                      error.bpmnElementId,
                      attempt.id,
                    );
                    yield* endAttempt(
                      tx,
                      execution,
                      attempt,
                      "unknown",
                      unknownOutcome,
                    );
                    return undefined;
                  }),
              ),
            );
            if (progressed === undefined) return;
            yield* saveProcessInstance(tx, progressed);
            const endedAt = yield* timestamp;
            const boundaryNodeId = next.modeledError?.handlerNodeId;
            const boundaryEventId =
              boundaryNodeId === undefined
                ? undefined
                : findElement(boundaryNodeId).node?.id;
            yield* replaceCurrentAttempt(tx, execution, {
              ...attempt,
              endedAt,
              ...(outcome.status === "faulted"
                ? {
                    state: "faulted",
                    faultCode: outcome.code,
                    ...(boundaryEventId === undefined
                      ? {}
                      : { boundaryEventId }),
                  }
                : { state: "completed", result: outcome.result }),
            });
            yield* clearAssignmentIssue(tx, process.id, {
              kind: "service-task",
              id: execution.id,
            });
          }),
        )
        .pipe(
          Effect.catchCause((cause) => {
            const failure = Cause.findErrorOption(cause);
            return Option.exists(
              failure,
              (error) => error._tag === "StorageConflict",
            )
              ? mark(work, "conflict", storageConflict)
              : mark(work, "unknown", unknownOutcome);
          }),
        );
    },
  );

  const run = Effect.fn("ServiceWorker.run")(function* (work: Work) {
    // Claim committed before any extension code starts. Only the external
    // invocation is interruptible once the job has been admitted.
    const outcome = yield* invoke(work);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if ((yield* Ref.get(phase)) !== "stopping")
          yield* settle(work, outcome);
      }),
    );
  });

  const fill = Effect.gen(function* () {
    while (
      (yield* Ref.get(phase)) === "open" &&
      (yield* Ref.get(active)) < workerCount
    ) {
      const work = yield* claimAvailable;
      if (work === undefined) return;
      if ((yield* Ref.get(phase)) !== "open") {
        yield* mark(work, "unknown", unknownOutcome);
        return;
      }
      yield* Ref.update(active, (count) => count + 1);
      yield* FiberSet.run(
        jobs,
        run(work).pipe(
          Effect.onInterrupt(() =>
            Ref.get(phase).pipe(
              Effect.flatMap((current) =>
                current === "stopping"
                  ? Effect.void
                  : mark(work, "unknown", unknownOutcome),
              ),
            ),
          ),
          Effect.catchCause(handleFailure),
          Effect.ensuring(
            Effect.andThen(
              Ref.update(active, (count) => count - 1),
              signal,
            ),
          ),
          Effect.interruptible,
        ),
      );
    }
  });

  const coordinator = yield* Effect.forkIn(workerScope)(
    Effect.gen(function* () {
      while ((yield* Ref.get(phase)) === "open") {
        yield* Queue.take(pending);
        yield* Effect.catchCause(fill, handleFailure);
      }
    }).pipe(Effect.interruptible),
  );

  yield* Scope.provide(
    Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Ref.set(phase, "draining");
        yield* signal;
        // Finish a claim already in progress before counting the grace interval.
        yield* Fiber.await(coordinator);
        const settled = yield* FiberSet.awaitEmpty(jobs).pipe(
          Effect.as(true),
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: shutdownGraceMs,
            orElse: () => Effect.succeed(false),
          }),
        );
        yield* Ref.set(phase, "stopping");
        // This waits for DB writes already in progress and interrupts any open
        // external calls. Only then can the recovery transaction inspect state.
        yield* FiberSet.clear(jobs);
        if (!settled || (yield* Ref.get(needsRecovery)))
          yield* Effect.orDie(recoverInterrupted);
      }),
    ),
    workerScope,
  );

  return { wake } satisfies ServiceRunner;
});
