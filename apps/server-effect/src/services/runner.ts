import { type Persistence, PersistenceError } from "@getriebe/persistence";
import {
  decodeProcessData,
  encodeProcessValue,
  type ProcessData,
} from "@getriebe/process-values";
import {
  clearAssignmentIssue,
  recordAssignmentIssue,
} from "../instances/assignment-issues.ts";
import { applyResult, validateResult } from "../instances/data.ts";
import { compileVersion, driveInstance } from "../instances/execution.ts";
import {
  getProcessInstance,
  type InstanceData,
  saveProcessInstance,
} from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import { RecipientResolutionError } from "../worklist/recipient.ts";
import { matchesPorts, type ServiceHandler } from "./handlers.ts";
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
  | { readonly status: "failed"; readonly diagnostic: ServiceDiagnostic };

const handlerFailure = {
  severity: "error",
  code: "service-handler-failed",
  message: "The service handler reported a technical failure",
} satisfies ServiceDiagnostic;
const invalidResult = {
  severity: "error",
  code: "invalid-service-result",
  message: "Service handler result does not match the declared output ports",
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

async function gracePeriod(work: readonly Promise<void>[]): Promise<void> {
  if (work.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(work),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, shutdownGraceMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface RunnerDependencies {
  readonly persistence: Persistence;
  readonly handlers: ReadonlyMap<string, ServiceHandler>;
  readonly reportError: () => void;
}

export class ServiceRunner {
  readonly #jobs = new Set<Promise<void>>();
  readonly #settlements = new Set<Promise<void>>();
  #fill: Promise<void> | undefined;
  #dirty = false;
  #closing = false;
  #closed = false;
  #needsRecovery = false;

  readonly #binding: RunnerDependencies;

  constructor(binding: RunnerDependencies) {
    this.#binding = binding;
  }

  async recoverInterrupted(): Promise<void> {
    await this.#binding.persistence.transaction(async (tx) => {
      for (const execution of await listServiceExecutions(tx)) {
        const attempt = currentAttempt(execution);
        if (attempt.state === "running")
          await replaceCurrentAttempt(
            tx,
            execution,
            ended(attempt, "unknown", unknownOutcome),
          );
      }
    });
  }

  wake(): void {
    if (this.#closing) return;
    this.#dirty = true;
    if (this.#fill) return;
    this.#fill = this.#schedule()
      .catch(this.#reportError)
      .finally(() => {
        this.#fill = undefined;
        if (this.#dirty) this.wake();
      });
  }

  async close(): Promise<void> {
    this.#closing = true;
    await this.#fill;
    await gracePeriod([...this.#jobs]);
    this.#closed = true;
    const outstanding = this.#jobs.size > 0;
    // Handlers may still be running. Only drain outcomes that crossed the
    // storage boundary before the grace period expired.
    await Promise.allSettled(this.#settlements);
    if (outstanding || this.#needsRecovery) await this.recoverInterrupted();
  }

  readonly #reportError = () => {
    this.#needsRecovery = true;
    this.#binding.reportError();
  };

  async #schedule(): Promise<void> {
    this.#dirty = false;
    while (!this.#closing && this.#jobs.size < workerCount) {
      const work = await this.#claimWithRetry();
      if (work === undefined) break;
      if (this.#closing) {
        await this.#mark(work, "unknown", unknownOutcome);
        break;
      }
      const job = this.#run(work)
        .catch(this.#reportError)
        .finally(() => {
          this.#jobs.delete(job);
          this.wake();
        });
      this.#jobs.add(job);
    }
  }

  async #claimWithRetry(): Promise<Work | undefined> {
    // A rejected claim has committed no invocation marker or external effect.
    for (let retry = 0; ; retry++) {
      try {
        return await this.#claim();
      } catch (cause) {
        if (
          retry >= 2 ||
          !(cause instanceof PersistenceError) ||
          cause.code !== "conflict"
        )
          throw cause;
      }
    }
  }

  async #claim(): Promise<Work | undefined> {
    let work: Work | undefined;
    try {
      return await this.#binding.persistence.transaction(async (tx) => {
        for (const execution of await listServiceExecutions(tx)) {
          const attempt = currentAttempt(execution);
          if (attempt.state !== "pending") continue;
          const process = await getProcessInstance(tx, execution.instanceId);
          if (
            !process ||
            process.versionId !== execution.versionId ||
            process.status !== "active"
          ) {
            await replaceCurrentAttempt(
              tx,
              execution,
              ended(attempt, "unknown", unknownOutcome),
            );
            continue;
          }
          if (
            attempt.capturedVersion !== undefined &&
            attempt.capturedVersion !== process.dataVersion
          ) {
            await replaceCurrentAttempt(
              tx,
              execution,
              ended(attempt, "conflict", conflict),
            );
            continue;
          }
          const version = await getModelVersion(tx, execution.versionId);
          if (!version)
            throw new TypeError("Service task model version is unavailable");
          const instance = compileVersion(version).restore(
            process.workflowSnapshot,
          );
          if (
            instance.status !== "running" ||
            !instance.activities.some(({ id }) => id === execution.activityId)
          ) {
            await replaceCurrentAttempt(
              tx,
              execution,
              ended(attempt, "failed", inactiveActivity),
            );
            continue;
          }
          const claimed = {
            ...attempt,
            state: "running",
            startedAt: new Date().toISOString(),
          } as const;
          await replaceCurrentAttempt(tx, execution, claimed);
          work = { execution, attempt: claimed };
          return work;
        }
        return undefined;
      });
    } catch (cause) {
      if (
        work &&
        cause instanceof PersistenceError &&
        cause.code === "commit-unknown"
      )
        await this.#mark(work, "unknown", unknownOutcome);
      throw cause;
    }
  }

  async #invoke(work: Work): Promise<Outcome> {
    const { execution, attempt } = work;
    const handler = this.#binding.handlers.get(execution.handler);
    if (
      !handler ||
      !matchesPorts(handler.inputs, execution.inputs) ||
      !matchesPorts(handler.outputs, execution.outputs)
    )
      return { status: "failed", diagnostic: missingHandler };
    let output: ProcessData;
    try {
      const inputs = decodeProcessData(handler.inputs, attempt.inputs);
      output = await handler.invoke(inputs, {
        instanceId: execution.instanceId,
        versionId: execution.versionId,
        executionId: execution.id,
        attemptId: attempt.id,
      });
    } catch {
      return { status: "failed", diagnostic: handlerFailure };
    }
    try {
      const wire = Object.fromEntries(
        Object.entries(output).map(([key, value]) => {
          if (
            value === undefined ||
            !Object.hasOwn(handler.outputs, key) ||
            handler.outputs[key] !== value.kind
          )
            throw new TypeError("Service output does not match its schema");
          // Reject malformed runtime values before converting a long to its string representation.
          if (value.kind === "long" && typeof value.value !== "bigint")
            throw new TypeError("Long service output must be a bigint");
          return [key, encodeProcessValue(value)];
        }),
      );
      return {
        status: "succeeded",
        result: validateResult(execution.outputs, wire),
      };
    } catch {
      return { status: "failed", diagnostic: invalidResult };
    }
  }

  async #run(work: Work): Promise<void> {
    // The claim transaction committed before any extension code is invoked.
    const outcome = await this.#invoke(work);
    if (this.#closed) return;
    const settlement = this.#settle(work, outcome);
    this.#settlements.add(settlement);
    try {
      await settlement;
    } finally {
      this.#settlements.delete(settlement);
    }
  }

  async #settle(work: Work, outcome: Outcome): Promise<void> {
    if (outcome.status === "failed") {
      await this.#mark(work, "failed", outcome.diagnostic);
      return;
    }
    try {
      await this.#binding.persistence.transaction(async (tx) => {
        const execution = await getServiceExecution(tx, work.execution.id);
        if (!execution) return;
        const attempt = currentAttempt(execution);
        if (attempt.id !== work.attempt.id || attempt.state !== "running")
          return;

        const process = await getProcessInstance(tx, execution.instanceId);
        const version = await getModelVersion(tx, execution.versionId);
        if (
          !process ||
          !version ||
          process.versionId !== version.id ||
          process.status !== "active"
        ) {
          await replaceCurrentAttempt(
            tx,
            execution,
            ended(attempt, "unknown", unknownOutcome),
          );
          return;
        }
        if (
          attempt.capturedVersion !== undefined &&
          attempt.capturedVersion !== process.dataVersion
        ) {
          await replaceCurrentAttempt(
            tx,
            execution,
            ended(attempt, "conflict", conflict),
          );
          return;
        }
        const workflow = compileVersion(version);
        const next = workflow.completeActivity(
          workflow.restore(process.workflowSnapshot),
          execution.activityId,
        );
        if (next.executedNodeId !== execution.bpmnElementId)
          throw new Error("Workflow did not accept the service result");
        let progressed: typeof process;
        try {
          progressed = await driveInstance(
            tx,
            {
              ...applyResult(process, execution.outputs, outcome.result),
              workflowSnapshot: next.instance.snapshot(),
            },
            version,
          );
        } catch (error) {
          if (!(error instanceof RecipientResolutionError)) throw error;
          await recordAssignmentIssue(
            tx,
            process.id,
            { kind: "service-task", id: execution.id },
            error.bpmnElementId,
            attempt.id,
          );
          await replaceCurrentAttempt(
            tx,
            execution,
            ended(attempt, "unknown", unknownOutcome),
          );
          return;
        }
        await saveProcessInstance(tx, progressed);
        // The completed attempt is the successful audit entry and retains its historical result.
        await replaceCurrentAttempt(tx, execution, {
          ...attempt,
          state: "completed",
          result: outcome.result,
          endedAt: new Date().toISOString(),
        });
        await clearAssignmentIssue(tx, process.id, {
          kind: "service-task",
          id: execution.id,
        });
      });
    } catch (cause) {
      if (cause instanceof PersistenceError && cause.code === "conflict") {
        await this.#mark(work, "conflict", storageConflict);
      } else {
        // If commit actually succeeded, this conditional write leaves it alone.
        await this.#mark(work, "unknown", unknownOutcome);
      }
    }
  }

  async #mark(
    work: Work,
    state: "unknown" | "conflict" | "failed",
    diagnostic: ServiceDiagnostic,
  ): Promise<void> {
    await this.#binding.persistence.transaction(async (tx) => {
      const current = await getServiceExecution(tx, work.execution.id);
      if (!current) return;
      const attempt = currentAttempt(current);
      if (attempt.id === work.attempt.id && attempt.state === "running")
        await replaceCurrentAttempt(
          tx,
          current,
          ended(attempt, state, diagnostic),
        );
    });
  }
}
