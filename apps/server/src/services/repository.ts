import { randomUUID } from "node:crypto";
import type {
  BpmnConnectorBinding,
  BpmnDataInput,
  BpmnDataOutput,
} from "@getriebe/bpmn";
import { findBpmnNode } from "@getriebe/bpmn";
import type { JsonValue } from "@getriebe/persistence";
import {
  splitCalledElementId,
  type WorkflowActivity,
  type WorkflowInstance,
} from "@getriebe/workflow";
import { Clock, Data, Effect } from "effect";
import type { Account } from "../auth/accounts.ts";
import { retainUserReference } from "../auth/references.ts";
import {
  activityData,
  captureDataVersion,
  frozenInputs,
  subProcessPath,
} from "../instances/data.ts";
import type {
  InstanceData,
  ProcessInstance,
  SubProcessPath,
} from "../instances/repository.ts";
import type { StoredModelVersion } from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";

export type ServiceAttemptState =
  | "pending"
  | "running"
  | "completed"
  | "faulted"
  | "failed"
  | "conflict"
  | "unknown"
  | "withdrawn";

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
  readonly capturedInputVersion?: number;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly terminateEventId?: string;
  readonly errorEventId?: string;
  readonly boundaryEventId?: string;
  readonly requestedBy?: { readonly id: string; readonly displayName: string };
  readonly diagnostics: readonly ServiceDiagnostic[];
  readonly result?: InstanceData;
  readonly faultCode?: string;
}

export interface ServiceExecution {
  readonly id: string;
  readonly instanceId: string;
  readonly versionId: string;
  readonly activityId: string;
  readonly bpmnElementId: string;
  readonly scopePath?: SubProcessPath;
  readonly handler: string;
  readonly connector?: BpmnConnectorBinding;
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

export const getServiceExecution = Effect.fn("ServiceTask.getExecution")(
  function* (tx: StorageTransaction, id: string) {
    const value = yield* tx.get(namespace, id);
    return value === undefined ? undefined : readExecution(value, id);
  },
);

export const listServiceExecutions = Effect.fn("ServiceTask.listExecutions")(
  function* (tx: StorageTransaction) {
    return (yield* tx.list(namespace)).map(({ id, value }) =>
      readExecution(value, id),
    );
  },
);

const saveServiceExecution = Effect.fn("ServiceTask.saveExecution")(function* (
  tx: StorageTransaction,
  execution: ServiceExecution,
) {
  yield* tx.put(namespace, execution.id, {
    format: 1,
    execution: JSON.stringify(execution),
  });
});

export function currentAttempt(execution: ServiceExecution): ServiceAttempt {
  const latest = execution.attempts.at(-1);
  if (!latest) throw new TypeError("Service execution has no attempt");
  return latest;
}

export const replaceCurrentAttempt = Effect.fn(
  "ServiceTask.replaceCurrentAttempt",
)(function* (
  tx: StorageTransaction,
  execution: ServiceExecution,
  attempt: ServiceAttempt,
) {
  if (currentAttempt(execution).id !== attempt.id)
    throw new TypeError("Service attempt changed");
  yield* saveServiceExecution(tx, {
    ...execution,
    attempts: [...execution.attempts.slice(0, -1), attempt],
  });
});

const retryCaution = {
  severity: "warning",
  code: "external-effect-possible",
  message: "A previous attempt may already have affected an external system",
} satisfies ServiceDiagnostic;

function prepareAttempt(
  execution: Pick<
    ServiceExecution,
    "id" | "versionId" | "inputs" | "outputs" | "scopePath"
  >,
  instance: ProcessInstance,
  data: InstanceData,
  createdAt: string,
  actor?: Pick<Account, "id" | "displayName">,
): ServiceAttempt | undefined {
  const inputs = frozenInputs(data, execution.inputs);
  if (!inputs) return undefined;
  const capturedVersion = captureDataVersion(
    instance,
    execution.inputs,
    execution.outputs,
    execution.scopePath,
  );
  const capturedInputVersion = captureDataVersion(
    instance,
    execution.inputs,
    [],
    execution.scopePath,
  );
  return {
    id: randomUUID(),
    executionId: execution.id,
    versionId: execution.versionId,
    state: "pending",
    inputs,
    createdAt,
    ...(capturedVersion === undefined ? {} : { capturedVersion }),
    ...(capturedInputVersion === undefined ? {} : { capturedInputVersion }),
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
  instance: WorkflowInstance,
  activity: WorkflowActivity,
) {
  const key = [process.id, activity.id].join(":");
  if ((yield* tx.get(activationIndex, key)) !== undefined) return;
  const node = findBpmnNode(
    version.definition,
    splitCalledElementId(activity.nodeId)?.elementId ?? activity.nodeId,
  );
  if (node?.kind !== "serviceTask")
    throw new TypeError("Active service task has no model binding");
  const scopePath = subProcessPath(instance, activity.scopeExecutionId);
  const data = activityData(process, instance, activity.scopeExecutionId);
  const spec = {
    id: randomUUID(),
    instanceId: process.id,
    versionId: version.id,
    activityId: activity.id,
    bpmnElementId: node.id,
    ...(scopePath === undefined ? {} : { scopePath }),
    handler: node.handler ?? node.connector.id,
    ...(node.connector === undefined ? {} : { connector: node.connector }),
    inputs: node.inputs,
    outputs: node.outputs,
  };
  const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const attempt = prepareAttempt(spec, process, data, createdAt);
  if (!attempt) throw new TypeError("Active service task lacks input values");
  yield* tx.put(activationIndex, key, spec.id);
  yield* saveServiceExecution(tx, { ...spec, attempts: [attempt] });
});

export const withdrawServiceActivity = Effect.fn("ServiceTask.withdraw")(
  function* (
    tx: StorageTransaction,
    instanceId: string,
    activityId: string,
    cause:
      | { readonly terminateEventId: string }
      | { readonly errorEventId: string; readonly boundaryEventId?: string }
      | { readonly boundaryEventId: string },
    endedAt: string,
  ) {
    const id = yield* tx.get(activationIndex, `${instanceId}:${activityId}`);
    if (id === undefined) return;
    if (typeof id !== "string")
      throw new TypeError("Invalid Service Task activation index");
    const execution = yield* getServiceExecution(tx, id);
    if (execution === undefined)
      throw new TypeError("Missing Service Task execution");
    const attempt = currentAttempt(execution);
    if (
      attempt.state === "completed" ||
      attempt.state === "faulted" ||
      attempt.state === "withdrawn"
    )
      return;
    yield* replaceCurrentAttempt(tx, execution, {
      ...attempt,
      state: "withdrawn",
      ...cause,
      endedAt: attempt.endedAt ?? endedAt,
    });
    return execution.id;
  },
);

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
    data: InstanceData,
  ) {
    const latest = currentAttempt(execution);
    if (latest.state === "running" || latest.state === "pending")
      return yield* new ServiceRetryRejected({
        reason: "attempt-already-running",
      });
    if (latest.state === "completed" || latest.state === "faulted")
      return yield* new ServiceRetryRejected({
        reason: "service-already-complete",
      });
    if (instance.status !== "active")
      return yield* new ServiceRetryRejected({ reason: "service-not-active" });
    const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const attempt = prepareAttempt(execution, instance, data, createdAt, actor);
    if (!attempt)
      return yield* new ServiceRetryRejected({
        reason: "service-awaiting-inputs",
      });
    yield* retainUserReference(tx, actor.id);
    yield* saveServiceExecution(tx, {
      ...execution,
      attempts: [...execution.attempts, attempt],
    });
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
