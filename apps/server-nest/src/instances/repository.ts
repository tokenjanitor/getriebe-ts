import type { JsonValue, StorageTransaction } from "@getriebe/persistence";

const namespace = "process-instances";
export type InstanceStatus = "active" | "completed";
export type InstanceData = Readonly<Record<string, string | boolean>>;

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
  readonly issues: readonly InstanceIssue[];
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
    issues,
  } = value;
  if (
    typeof modelId !== "string" ||
    typeof versionId !== "string" ||
    typeof startedBy !== "string" ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string" ||
    (status !== "active" && status !== "completed") ||
    typeof workflowSnapshot !== "string" ||
    !isRecord(data) ||
    typeof dataVersion !== "number" ||
    !Number.isSafeInteger(dataVersion) ||
    dataVersion < 0 ||
    !Array.isArray(issues)
  ) {
    throw new TypeError("Invalid stored process instance");
  }

  const fields: [string, string | boolean][] = [];
  for (const [key, field] of Object.entries(data)) {
    if (typeof field !== "string" && typeof field !== "boolean") {
      throw new TypeError("Invalid value in stored process instance");
    }
    fields.push([key, field]);
  }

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
    issues: issues.map(readIssue),
  };
}

export async function getProcessInstance(
  tx: StorageTransaction,
  id: string,
): Promise<ProcessInstance | undefined> {
  const record = await tx.get(namespace, id);
  return record === undefined ? undefined : readInstance(id, record);
}

export async function listProcessInstances(
  tx: StorageTransaction,
): Promise<readonly ProcessInstance[]> {
  return (await tx.list(namespace)).map(({ id, value }) =>
    readInstance(id, value),
  );
}

export async function saveProcessInstance(
  tx: StorageTransaction,
  instance: ProcessInstance,
): Promise<void> {
  const { id, issues, ...record } = instance;
  await tx.put(namespace, id, {
    ...record,
    issues: issues.map((issue) => ({ ...issue })),
  });
}
