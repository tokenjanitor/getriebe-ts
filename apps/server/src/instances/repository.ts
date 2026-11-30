import type { JsonValue } from "@getriebe/persistence";
import type { EncodedProcessValue } from "@getriebe/process-values";
import { Effect } from "effect";
import type { StorageTransaction } from "../persistence/transactions.ts";

const namespace = "process-instances";
export type InstanceStatus = "active" | "completed" | "failed";
export type InstanceData = Readonly<Record<string, EncodedProcessValue>>;

export type SubProcessPath = readonly {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly targetVersionId?: string;
}[];

export interface InstanceIssue {
  readonly type: string;
  readonly title: string;
  readonly lastOccurredAt?: string;
  readonly detail?: string;
  readonly bpmnElementId?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly serviceExecutionId?: string;
}

export interface DecisionEvent {
  readonly executionId: string;
  readonly bpmnElementId: string;
  readonly decisionTableId: string;
  readonly ruleId: string;
  readonly at: string;
  readonly scopePath?: SubProcessPath;
}

export interface ReminderEvent {
  readonly bpmnElementId: string;
  readonly activityId: string;
  readonly versionId: string;
  readonly dueAt: string;
  readonly firedAt: string;
  readonly scopePath?: SubProcessPath;
}

export interface CallEvent {
  readonly event: "started" | "returned" | "withdrawn";
  readonly executionId: string;
  readonly bpmnElementId: string;
  readonly callerVersionId: string;
  readonly targetVersionId: string;
  readonly parentExecutionId?: string;
  readonly at: string;
}

export interface ModeledErrorEvent {
  readonly at: string;
  readonly errorCode: string;
  readonly source: {
    readonly bpmnElementId: string;
    readonly versionId: string;
    readonly serviceExecutionId?: string;
    readonly serviceAttemptId?: string;
  };
  readonly scopePath?: SubProcessPath;
  readonly handler?: {
    readonly bpmnElementId: string;
    readonly versionId: string;
    readonly callExecutionId?: string;
    readonly serviceActivityId?: string;
  };
}

export interface ProcessInstance {
  readonly id: string;
  readonly modelId: string;
  readonly versionId: string;
  readonly startedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: InstanceStatus;
  readonly workflowSnapshot: string;
  readonly data: InstanceData;
  readonly dataVersion: number;
  readonly fieldVersions?: Readonly<Record<string, number>>;
  readonly issues: readonly InstanceIssue[];
  readonly decisionHistory?: readonly DecisionEvent[];
  readonly reminderHistory?: readonly ReminderEvent[];
  readonly callHistory?: readonly CallEvent[];
  readonly modeledErrors?: readonly ModeledErrorEvent[];
}

type JsonRecord = { readonly [key: string]: JsonValue };

function isRecord(value: JsonValue | undefined): value is JsonRecord {
  return (
    value !== undefined &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function isProcessValue(value: JsonValue): value is EncodedProcessValue {
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (!Array.isArray(value)) return false;
  const items: readonly unknown[] = value;
  return (
    items.every((item) => typeof item === "string") ||
    items.every((item) => typeof item === "boolean")
  );
}

function readIssue(value: JsonValue): InstanceIssue {
  if (
    !isRecord(value) ||
    typeof value.type !== "string" ||
    typeof value.title !== "string"
  ) {
    throw new TypeError("Invalid stored instance issue");
  }
  const {
    type,
    title,
    detail,
    bpmnElementId,
    taskId,
    serviceExecutionId,
    lastOccurredAt,
  } = value;
  return {
    type,
    title,
    ...(typeof lastOccurredAt === "string" ? { lastOccurredAt } : {}),
    ...(typeof detail === "string" ? { detail } : {}),
    ...(typeof bpmnElementId === "string" ? { bpmnElementId } : {}),
    ...(typeof taskId === "string" ? { taskId } : {}),
    ...(typeof serviceExecutionId === "string" ? { serviceExecutionId } : {}),
  };
}

function readDecisionEvent(value: JsonValue): DecisionEvent {
  if (
    !isRecord(value) ||
    typeof value.executionId !== "string" ||
    typeof value.bpmnElementId !== "string" ||
    typeof value.decisionTableId !== "string" ||
    typeof value.ruleId !== "string" ||
    typeof value.at !== "string"
  )
    throw new TypeError("Invalid stored decision event");
  const { executionId, bpmnElementId, decisionTableId, ruleId, at, scopePath } =
    value;
  const event = { executionId, bpmnElementId, decisionTableId, ruleId, at };
  if (scopePath === undefined) return event;
  return { ...event, scopePath: readScopePath(scopePath) };
}

function readReminderEvent(value: JsonValue): ReminderEvent {
  if (!isRecord(value)) throw new TypeError("Invalid stored reminder event");
  const { bpmnElementId, activityId, versionId, dueAt, firedAt, scopePath } =
    value;
  if (
    typeof bpmnElementId !== "string" ||
    typeof activityId !== "string" ||
    typeof versionId !== "string" ||
    typeof dueAt !== "string" ||
    typeof firedAt !== "string"
  )
    throw new TypeError("Invalid stored reminder event");
  return {
    bpmnElementId,
    activityId,
    versionId,
    dueAt,
    firedAt,
    ...(scopePath === undefined ? {} : { scopePath: readScopePath(scopePath) }),
  };
}

function readScopePath(value: JsonValue): SubProcessPath {
  if (!Array.isArray(value))
    throw new TypeError("Invalid stored execution scope");
  return value.map((scope) => {
    if (
      !isRecord(scope) ||
      typeof scope.id !== "string" ||
      typeof scope.bpmnElementId !== "string"
    )
      throw new TypeError("Invalid stored execution scope");
    return {
      id: scope.id,
      bpmnElementId: scope.bpmnElementId,
      ...(typeof scope.targetVersionId === "string"
        ? { targetVersionId: scope.targetVersionId }
        : {}),
    };
  });
}

function readModeledError(value: JsonValue): ModeledErrorEvent {
  if (!isRecord(value)) throw new TypeError("Invalid stored BPMN Error");
  const { at, errorCode, source, scopePath, handler } = value;
  if (
    typeof at !== "string" ||
    typeof errorCode !== "string" ||
    errorCode.trim() === "" ||
    !isRecord(source) ||
    typeof source.bpmnElementId !== "string" ||
    typeof source.versionId !== "string" ||
    (source.serviceExecutionId !== undefined &&
      typeof source.serviceExecutionId !== "string") ||
    (source.serviceAttemptId !== undefined &&
      typeof source.serviceAttemptId !== "string") ||
    (handler !== undefined &&
      (!isRecord(handler) ||
        typeof handler.bpmnElementId !== "string" ||
        typeof handler.versionId !== "string" ||
        (typeof handler.callExecutionId !== "string" &&
          typeof handler.serviceActivityId !== "string")))
  )
    throw new TypeError("Invalid stored BPMN Error");
  return {
    at,
    errorCode,
    source: {
      bpmnElementId: source.bpmnElementId,
      versionId: source.versionId,
      ...(source.serviceExecutionId === undefined
        ? {}
        : { serviceExecutionId: source.serviceExecutionId }),
      ...(source.serviceAttemptId === undefined
        ? {}
        : { serviceAttemptId: source.serviceAttemptId }),
    },
    ...(scopePath === undefined ? {} : { scopePath: readScopePath(scopePath) }),
    ...(handler === undefined
      ? {}
      : {
          handler: {
            bpmnElementId: handler.bpmnElementId as string,
            versionId: handler.versionId as string,
            ...(typeof handler.callExecutionId === "string"
              ? { callExecutionId: handler.callExecutionId }
              : {}),
            ...(typeof handler.serviceActivityId === "string"
              ? { serviceActivityId: handler.serviceActivityId }
              : {}),
          },
        }),
  };
}

function readCallEvent(value: JsonValue): CallEvent {
  if (!isRecord(value))
    throw new TypeError("Invalid stored Call Activity event");
  const {
    event,
    executionId,
    bpmnElementId,
    callerVersionId,
    targetVersionId,
    parentExecutionId,
    at,
  } = value;
  if (
    (event !== "started" && event !== "returned" && event !== "withdrawn") ||
    typeof executionId !== "string" ||
    typeof bpmnElementId !== "string" ||
    typeof callerVersionId !== "string" ||
    typeof targetVersionId !== "string" ||
    typeof at !== "string" ||
    (parentExecutionId !== undefined && typeof parentExecutionId !== "string")
  )
    throw new TypeError("Invalid stored Call Activity event");
  return {
    event,
    executionId,
    bpmnElementId,
    callerVersionId,
    targetVersionId,
    at,
    ...(parentExecutionId === undefined ? {} : { parentExecutionId }),
  };
}

function readInstance(id: string, value: JsonValue): ProcessInstance {
  if (!isRecord(value)) throw new TypeError("Invalid stored process instance");
  const {
    modelId,
    versionId,
    startedBy,
    createdAt,
    updatedAt,
    status,
    workflowSnapshot,
    data,
    dataVersion = 0,
    fieldVersions,
    issues,
    decisionHistory,
    reminderHistory,
    callHistory,
    modeledErrors,
  } = value;
  if (
    typeof modelId !== "string" ||
    typeof versionId !== "string" ||
    typeof startedBy !== "string" ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string" ||
    (status !== "active" && status !== "completed" && status !== "failed") ||
    typeof workflowSnapshot !== "string" ||
    !isRecord(data) ||
    typeof dataVersion !== "number" ||
    !Number.isSafeInteger(dataVersion) ||
    dataVersion < 0 ||
    !Array.isArray(issues) ||
    (decisionHistory !== undefined && !Array.isArray(decisionHistory)) ||
    (reminderHistory !== undefined && !Array.isArray(reminderHistory)) ||
    (callHistory !== undefined && !Array.isArray(callHistory)) ||
    (modeledErrors !== undefined && !Array.isArray(modeledErrors))
  ) {
    throw new TypeError("Invalid stored process instance");
  }

  const fields: [string, EncodedProcessValue][] = [];
  for (const [key, field] of Object.entries(data)) {
    if (!isProcessValue(field)) {
      throw new TypeError("Invalid value in stored process instance");
    }
    fields.push([key, field]);
  }

  if (
    fieldVersions !== undefined &&
    (!isRecord(fieldVersions) ||
      Object.values(fieldVersions).some(
        (version) =>
          typeof version !== "number" ||
          !Number.isSafeInteger(version) ||
          version < 0 ||
          version > dataVersion,
      ))
  )
    throw new TypeError("Invalid stored field versions");

  return {
    id,
    modelId,
    versionId,
    startedBy,
    createdAt,
    updatedAt,
    status,
    workflowSnapshot,
    data: Object.fromEntries(fields),
    dataVersion,
    ...(fieldVersions === undefined
      ? {}
      : { fieldVersions: fieldVersions as Readonly<Record<string, number>> }),
    issues: issues.map(readIssue),
    ...(callHistory === undefined
      ? {}
      : { callHistory: callHistory.map(readCallEvent) }),
    ...(decisionHistory === undefined
      ? {}
      : { decisionHistory: decisionHistory.map(readDecisionEvent) }),
    ...(reminderHistory === undefined
      ? {}
      : { reminderHistory: reminderHistory.map(readReminderEvent) }),
    ...(modeledErrors === undefined
      ? {}
      : { modeledErrors: modeledErrors.map(readModeledError) }),
  };
}

export const getProcessInstance = Effect.fn("Instances.getProcessInstance")(
  function* (tx: StorageTransaction, id: string) {
    const record = yield* tx.get(namespace, id);
    return record === undefined ? undefined : readInstance(id, record);
  },
);

export const listProcessInstances = Effect.fn("Instances.listProcessInstances")(
  function* (tx: StorageTransaction) {
    return (yield* tx.list(namespace)).map(({ id, value }) =>
      readInstance(id, value),
    );
  },
);

export const saveProcessInstance = Effect.fn("Instances.saveProcessInstance")(
  function* (tx: StorageTransaction, instance: ProcessInstance) {
    const {
      id,
      issues,
      decisionHistory,
      reminderHistory,
      callHistory,
      modeledErrors,
      ...record
    } = instance;
    yield* tx.put(namespace, id, {
      ...record,
      issues: issues.map((issue) => ({ ...issue })),
      ...(modeledErrors === undefined
        ? {}
        : {
            modeledErrors: modeledErrors.map(({ scopePath, ...event }) => ({
              ...event,
              ...(scopePath === undefined
                ? {}
                : { scopePath: scopePath.map((scope) => ({ ...scope })) }),
            })),
          }),
      ...(callHistory === undefined
        ? {}
        : { callHistory: callHistory.map((event) => ({ ...event })) }),
      ...(decisionHistory === undefined
        ? {}
        : { decisionHistory: decisionHistory.map((event) => ({ ...event })) }),
      ...(reminderHistory === undefined
        ? {}
        : {
            reminderHistory: reminderHistory.map(({ scopePath, ...event }) => ({
              ...event,
              ...(scopePath === undefined
                ? {}
                : { scopePath: scopePath.map((scope) => ({ ...scope })) }),
            })),
          }),
    });
  },
);
