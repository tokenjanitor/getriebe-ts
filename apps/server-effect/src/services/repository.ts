import { randomUUID } from "node:crypto";
import type { BpmnDataInput, BpmnDataOutput, BpmnNode } from "@getriebe/bpmn";
import type { JsonValue, StorageTransaction } from "@getriebe/persistence";
import type { WorkflowActivity } from "@getriebe/workflow";
import { Clock, Data, Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import { retainUserReference } from "../auth/references.ts";
import { captureDataVersion, frozenInputs } from "../instances/data.ts";
import type { InstanceData, ProcessInstance } from "../instances/repository.ts";
import type { StoredModelVersion } from "../models/versions.ts";
import { storageOperation } from "../persistence/transactions.ts";

export type ServiceAttemptState =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "conflict"
  | "unknown";

export interface ServiceDiagnostic {
  readonly severity: "warning" | "error";
  readonly code: string;
  readonly message: string;
}

export interface ServiceAttempt {
  readonly id: string;
  readonly executionId: string;
  readonly versionId: string;
  readonly state: ServiceAttemptState;
  readonly inputs: InstanceData;
  readonly capturedVersion?: number;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly requestedBy?: { readonly id: string; readonly displayName: string };
  readonly diagnostics: readonly ServiceDiagnostic[];
  readonly result?: InstanceData;
}

export interface ServiceExecution {
  readonly id: string;
  readonly instanceId: string;
  readonly versionId: string;
  readonly activityId: string;
  readonly bpmnElementId: string;
  readonly handler: string;
  readonly inputs: readonly BpmnDataInput[];
  readonly outputs: readonly BpmnDataOutput[];
  readonly attempts: readonly ServiceAttempt[];
}

const namespace = "service-executions";
const activationIndex = "service-activations";

function readExecution(value: JsonValue, id: string): ServiceExecution {
  if (
    !value ||
    typeof value !== "object" ||
    !("format" in value) ||
    value.format !== 1 ||
    !("execution" in value) ||
    typeof value.execution !== "string"
  )
    throw new TypeError("Invalid stored service execution");
  const parsed: unknown = JSON.parse(value.execution);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("id" in parsed) ||
    parsed.id !== id ||
    !("attempts" in parsed) ||
    !Array.isArray(parsed.attempts) ||
    parsed.attempts.length === 0
  )
    throw new TypeError("Invalid stored service attempts");
  return parsed as ServiceExecution;
}

export async function getServiceExecution(
  tx: StorageTransaction,
  id: string,
): Promise<ServiceExecution | undefined> {
  const value = await tx.get(namespace, id);
  return value === undefined ? undefined : readExecution(value, id);
}

export async function listServiceExecutions(
  tx: StorageTransaction,
): Promise<ServiceExecution[]> {
  return (await tx.list(namespace)).map(({ id, value }) =>
    readExecution(value, id),
  );
}

async function saveServiceExecution(
  tx: StorageTransaction,
  execution: ServiceExecution,
): Promise<void> {
  await tx.put(namespace, execution.id, {
    format: 1,
    execution: JSON.stringify(execution),
  });
}

export function currentAttempt(execution: ServiceExecution): ServiceAttempt {
  const latest = execution.attempts.at(-1);
  if (!latest) throw new TypeError("Service execution has no attempt");
  return latest;
}

export async function replaceCurrentAttempt(
  tx: StorageTransaction,
  execution: ServiceExecution,
  attempt: ServiceAttempt,
): Promise<void> {
  if (currentAttempt(execution).id !== attempt.id)
    throw new TypeError("Service attempt changed");
  await saveServiceExecution(tx, {
    ...execution,
    attempts: [...execution.attempts.slice(0, -1), attempt],
  });
}

const retryCaution = {
  severity: "warning",
  code: "external-effect-possible",
  message: "A previous attempt may already have affected an external system",
} satisfies ServiceDiagnostic;

function prepareAttempt(
  execution: Pick<ServiceExecution, "id" | "versionId" | "inputs" | "outputs">,
  instance: ProcessInstance,
  createdAt: string,
  actor?: Pick<Account, "id" | "displayName">,
): ServiceAttempt | undefined {
  const inputs = frozenInputs(instance.data, execution.inputs);
  if (!inputs) return undefined;
  const capturedVersion = captureDataVersion(
    instance,
    execution.inputs,
    execution.outputs,
  );
  return {
    id: randomUUID(),
    executionId: execution.id,
    versionId: execution.versionId,
    state: "pending",
    inputs,
    createdAt,
    ...(capturedVersion === undefined ? {} : { capturedVersion }),
    ...(actor === undefined
      ? {}
      : { requestedBy: { id: actor.id, displayName: actor.displayName } }),
    diagnostics: actor === undefined ? [] : [retryCaution],
  };
}

export const openServiceTask = Effect.fn("ServiceTask.open")(function* (
  tx: StorageTransaction,
  process: ProcessInstance,
  version: StoredModelVersion,
  activity: WorkflowActivity,
) {
  const key = [process.id, activity.id].join(":");
  if (
    (yield* storageOperation(() => tx.get(activationIndex, key))) !== undefined
  )
    return;
  const node = version.definition.nodes.find(
    (candidate): candidate is Extract<BpmnNode, { kind: "serviceTask" }> =>
      candidate.id === activity.nodeId && candidate.kind === "serviceTask",
  );
  if (!node) throw new TypeError("Active service task has no model binding");
  const spec = {
    id: randomUUID(),
    instanceId: process.id,
    versionId: version.id,
    activityId: activity.id,
    bpmnElementId: node.id,
    handler: node.handler,
    inputs: node.inputs,
    outputs: node.outputs,
  };
  const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const attempt = prepareAttempt(spec, process, createdAt);
  if (!attempt) throw new TypeError("Active service task lacks input values");
  yield* storageOperation(() => tx.put(activationIndex, key, spec.id));
  yield* storageOperation(() =>
    saveServiceExecution(tx, { ...spec, attempts: [attempt] }),
  );
});

export class ServiceRetryRejected extends Data.TaggedError(
  "ServiceRetryRejected",
)<{
  readonly reason:
    | "attempt-already-running"
    | "service-already-complete"
    | "service-not-active"
    | "service-awaiting-inputs";
}> {}

export const retryServiceTask = Effect.fn("ServiceTask.retryAttempt")(
  function* (
    tx: StorageTransaction,
    execution: ServiceExecution,
    actor: Account,
    instance: ProcessInstance,
  ) {
    const latest = currentAttempt(execution);
    if (latest.state === "running" || latest.state === "pending")
      return yield* new ServiceRetryRejected({
        reason: "attempt-already-running",
      });
    if (latest.state === "completed")
      return yield* new ServiceRetryRejected({
        reason: "service-already-complete",
      });
    if (
      instance.versionId !== execution.versionId ||
      instance.status !== "active"
    )
      return yield* new ServiceRetryRejected({ reason: "service-not-active" });
    const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const attempt = prepareAttempt(execution, instance, createdAt, actor);
    if (!attempt)
      return yield* new ServiceRetryRejected({
        reason: "service-awaiting-inputs",
      });
    yield* storageOperation(() => retainUserReference(tx, actor.id));
    yield* storageOperation(() =>
      saveServiceExecution(tx, {
        ...execution,
        attempts: [...execution.attempts, attempt],
      }),
    );
    return attempt;
  },
);

export function ended(
  attempt: ServiceAttempt,
  state: "failed" | "conflict" | "unknown",
  diagnostic: ServiceDiagnostic,
  endedAt: string,
): ServiceAttempt {
  return {
    ...attempt,
    state,
    endedAt,
    diagnostics: [...attempt.diagnostics, diagnostic],
  };
}

export const conflict = {
  severity: "error",
  code: "service-data-conflict",
  message: "Process data changed after the attempt captured its inputs",
} satisfies ServiceDiagnostic;

export const unknownOutcome = {
  severity: "warning",
  code: "service-outcome-unknown",
  message:
    "An external effect may have occurred. No result has been accepted for this attempt",
} satisfies ServiceDiagnostic;
