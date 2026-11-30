import { bpmnNames } from "@getriebe/bpmn";
import { Clock, Effect } from "effect";
import { subProcessPath } from "../instances/data.ts";
import { loadModelExecution } from "../instances/execution.ts";
import {
  getProcessInstance,
  listProcessInstances,
  type ProcessInstance,
  type SubProcessPath,
} from "../instances/repository.ts";
import { getModelVersion } from "../models/versions.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { listTasks, type UserTask } from "../worklist/repository.ts";
import { listProblems } from "./problem-query.ts";
import {
  currentAttempt,
  listServiceExecutions,
  type ServiceExecution,
} from "./repository.ts";

export const ageBands = ["under-hour", "under-day", "day-or-more"] as const;
export type AgeBand = (typeof ageBands)[number];

interface Activity {
  readonly id: string;
  readonly modelId: string;
  readonly versionId: string;
  readonly instanceId: string;
  readonly bpmnElementId: string;
  readonly name?: string;
  readonly modelName?: string;
  readonly kind: "user" | "service";
  readonly state: string;
  readonly openedAt: string;
  readonly scopePath?: SubProcessPath;
  readonly dueAt?: string;
  readonly role?: string;
  readonly assignee?: string;
}

function userActivity(task: UserTask): Activity {
  const {
    id,
    modelId,
    versionId,
    instanceId,
    bpmnElementId,
    scopePath,
    dueAt,
    role,
    assignee,
  } = task;
  return {
    id,
    modelId,
    versionId,
    instanceId,
    bpmnElementId,
    kind: "user",
    state: task.state === "open" && assignee ? "claimed" : task.state,
    openedAt: task.createdAt,
    ...(scopePath === undefined ? {} : { scopePath }),
    ...(dueAt === undefined ? {} : { dueAt }),
    ...(role === undefined ? {} : { role: role.name }),
    ...(assignee === undefined ? {} : { assignee: assignee.displayName }),
  };
}

function serviceActivity(
  execution: ServiceExecution,
  instance: ProcessInstance,
): Activity {
  const { id, versionId, instanceId, bpmnElementId, scopePath } = execution;
  const first = execution.attempts[0];
  if (first === undefined)
    throw new Error("Stored service execution has no attempts");
  const state = currentAttempt(execution).state;
  return {
    id,
    versionId,
    instanceId,
    bpmnElementId,
    modelId: instance.modelId,
    kind: "service",
    state: state === "pending" ? "waiting" : state,
    openedAt: first.createdAt,
    ...(scopePath === undefined ? {} : { scopePath }),
  };
}

const readActivities = Effect.fn("Operations.readActivities")(function* (
  tx: StorageTransaction,
  instances: ReadonlyMap<string, ProcessInstance>,
) {
  const tasks = yield* listTasks(tx);
  const services = yield* listServiceExecutions(tx);
  const items = tasks
    .filter((task) => instances.has(task.instanceId))
    .map(userActivity);
  for (const service of services) {
    const instance = instances.get(service.instanceId);
    if (instance !== undefined) items.push(serviceActivity(service, instance));
  }
  const versions = new Map<
    string,
    { names: ReadonlyMap<string, string>; processId: string }
  >();
  for (const versionId of new Set(items.map((item) => item.versionId))) {
    const version = yield* getModelVersion(tx, versionId);
    if (version !== undefined)
      versions.set(versionId, {
        names: bpmnNames(version.definition),
        processId: version.definition.processId,
      });
  }
  return items.map((item): Activity => {
    const version = versions.get(item.versionId);
    const name = version?.names.get(item.bpmnElementId);
    const modelName =
      version?.names.get(version.processId) ?? version?.processId;
    return {
      ...item,
      ...(name === undefined ? {} : { name }),
      ...(modelName === undefined ? {} : { modelName }),
    };
  });
});

function openActivities(
  tx: StorageTransaction,
  instances: readonly ProcessInstance[],
) {
  const running = new Map(
    instances
      .filter(({ status }) => status === "active")
      .map((instance) => [instance.id, instance]),
  );
  return readActivities(tx, running).pipe(
    Effect.map((items) =>
      items.filter(
        ({ state }) =>
          state !== "completed" && state !== "faulted" && state !== "withdrawn",
      ),
    ),
  );
}

export function ageBand(openedAt: string, asOf: number): AgeBand {
  const age = asOf - Date.parse(openedAt);
  if (age < 60 * 60 * 1_000) return "under-hour";
  if (age < 24 * 60 * 60 * 1_000) return "under-day";
  return "day-or-more";
}

export const listOpenActivities = Effect.fn("Operations.listOpenActivities")(
  function* (tx: StorageTransaction) {
    return yield* openActivities(tx, yield* listProcessInstances(tx));
  },
);

interface BacklogGroup {
  readonly modelId: string;
  readonly versionId: string;
  readonly bpmnElementId: string;
  readonly name?: string;
  readonly modelName?: string;
  readonly counts: Record<AgeBand, number>;
}

export const operations = Effect.fn("Operations.dashboard")(function* (
  tx: StorageTransaction,
) {
  const asOf = yield* Clock.currentTimeMillis;
  const instances = yield* listProcessInstances(tx);
  const problems = yield* listProblems(tx);
  const items = yield* openActivities(tx, instances);
  const groups = new Map<string, BacklogGroup>();
  for (const {
    modelId,
    versionId,
    bpmnElementId,
    openedAt,
    name,
    modelName,
  } of items) {
    const key = JSON.stringify([versionId, bpmnElementId]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        modelId,
        versionId,
        bpmnElementId,
        ...(name === undefined ? {} : { name }),
        ...(modelName === undefined ? {} : { modelName }),
        counts: { "under-hour": 0, "under-day": 0, "day-or-more": 0 },
      };
      groups.set(key, group);
    }
    group.counts[ageBand(openedAt, asOf)] += 1;
  }
  const total = ({ counts }: BacklogGroup) =>
    ageBands.reduce((sum, band) => sum + counts[band], 0);
  return {
    asOf: new Date(asOf).toISOString(),
    activeInstances: instances.filter(({ status }) => status === "active")
      .length,
    openProblems: problems.length,
    backlog: [...groups]
      .sort(
        ([leftKey, left], [rightKey, right]) =>
          total(right) - total(left) || leftKey.localeCompare(rightKey),
      )
      .map(([, group]) => group),
  };
});

export const instanceExecution = Effect.fn("Operations.instanceExecution")(
  function* (tx: StorageTransaction, instanceId: string) {
    const record = yield* getProcessInstance(tx, instanceId);
    if (record === undefined) return undefined;
    const version = yield* getModelVersion(tx, record.versionId);
    if (version === undefined) return undefined;
    const { workflow, findElement } = yield* loadModelExecution(tx, version);
    const displayId = (id: string) => findElement(id).node?.id ?? id;
    const instance = workflow.restore(record.workflowSnapshot);
    const activities = yield* readActivities(
      tx,
      new Map([[record.id, record]]),
    );
    activities.sort(
      (a, b) =>
        a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id),
    );
    return {
      activities,
      ...(record.modeledErrors === undefined
        ? {}
        : { modeledErrors: record.modeledErrors }),
      waitingJoins: workflow
        .waitingParallelJoins(instance)
        .map(({ nodeId, arrived, waitingFor, scopeExecutionId }) => {
          const scopePath = subProcessPath(instance, scopeExecutionId);
          return {
            bpmnElementId: displayId(nodeId),
            arrived: arrived.map(displayId),
            waitingFor: waitingFor.map(displayId),
            ...(scopePath === undefined ? {} : { scopePath }),
          };
        }),
    };
  },
);
