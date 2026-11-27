import { Inject, Injectable } from "@nestjs/common";
import type { SessionActor } from "../auth/accounts.ts";
import { requireActor } from "../auth/identity.ts";
import { retainUserReference } from "../auth/references.ts";
import { type PageQuery, paginate } from "../http/pagination.ts";
import { HttpProblem } from "../http/problems.ts";
import { selectStartableVersion } from "../models/versions.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import {
  serviceExecutionView,
  serviceIssue,
} from "../services/presentation.ts";
import { listServiceExecutions } from "../services/repository.ts";
import { taskSummary } from "../worklist/presentation.ts";
import { listTasks } from "../worklist/repository.ts";
import { canReadProcessInstance } from "./access.ts";
import { assignmentIssues } from "./assignment-issues.ts";
import { driveInstance, initializeInstance } from "./execution.ts";
import { publicIssue } from "./issue-view.ts";
import {
  getProcessInstance,
  listProcessInstances,
  type ProcessInstance,
  saveProcessInstance,
} from "./repository.ts";

export interface StartRequest {
  readonly versionId?: string;
  readonly data?: unknown;
}

export interface InstanceQuery extends PageQuery {
  readonly modelId?: string;
  readonly status?: string;
}

function viewOf(instance: ProcessInstance) {
  const { id, modelId, versionId, status, createdAt } = instance;
  return { id, modelId, versionId, status, createdAt };
}

@Injectable()
export class InstancesService {
  constructor(@Inject(serverRuntime) private readonly runtime: ServerRuntime) {}

  start(
    session: SessionActor | undefined,
    modelId: string,
    { versionId, data = {} }: StartRequest,
  ) {
    return this.runtime.persistence.transaction(async (tx) => {
      const actor = await requireActor(tx, session);
      if (!actor.permissions.includes("process_start")) {
        throw new HttpProblem(
          403,
          "forbidden",
          "Process start permission required",
        );
      }
      const version = await selectStartableVersion(
        tx,
        modelId,
        versionId,
        this.runtime.modelRegistry.availableCapabilities,
      );
      const started = initializeInstance(version, actor.id, data);
      const progressed = await driveInstance(tx, started, version);
      await saveProcessInstance(tx, progressed);
      await retainUserReference(tx, actor.id);
      return viewOf(progressed);
    });
  }

  list(session: SessionActor | undefined, query: InstanceQuery) {
    const { modelId, status } = query;
    if (
      modelId !== undefined &&
      (typeof modelId !== "string" ||
        modelId.length === 0 ||
        modelId.length > 128)
    ) {
      throw new HttpProblem(
        400,
        "invalid-model-filter",
        "Model ID filter must be a nonempty identifier",
      );
    }
    if (status !== undefined && status !== "active" && status !== "completed") {
      throw new HttpProblem(
        400,
        "invalid-status-filter",
        "Instance status must be active or completed",
      );
    }

    return this.runtime.persistence.transaction(async (tx) => {
      const actor = await requireActor(tx, session);
      const visible: ProcessInstance[] = [];
      for (const instance of await listProcessInstances(tx)) {
        if (
          (modelId === undefined || instance.modelId === modelId) &&
          (status === undefined || instance.status === status) &&
          (await canReadProcessInstance(tx, actor, instance))
        ) {
          visible.push(instance);
        }
      }
      const page = paginate(
        JSON.stringify(["instances", modelId ?? null, status ?? null]),
        visible,
        (instance) => `${instance.createdAt}/${instance.id}`,
        query,
        "descending",
      );
      return { ...page, items: page.items.map(viewOf) };
    });
  }

  details(session: SessionActor | undefined, instanceId: string) {
    return this.runtime.persistence.transaction(async (tx) => {
      const actor = await requireActor(tx, session);
      const record = await getProcessInstance(tx, instanceId);
      if (
        record === undefined ||
        !(await canReadProcessInstance(tx, actor, record))
      ) {
        throw new HttpProblem(
          404,
          "instance-not-found",
          "Process instance not found",
        );
      }
      const services = (await listServiceExecutions(tx)).filter(
        ({ instanceId }) => instanceId === record.id,
      );
      const assignmentProblems = await assignmentIssues(tx, record.id);
      const serviceIssues = services.flatMap((execution) => {
        const issue = serviceIssue(execution);
        const currentAttemptId = execution.attempts.at(-1)?.id;
        const represented = assignmentProblems.some(
          (problem) =>
            problem.serviceExecutionId === execution.id &&
            problem.attemptId === currentAttemptId,
        );
        return issue === undefined || represented ? [] : [issue];
      });
      return {
        ...viewOf(record),
        data: record.data,
        issues: [...record.issues, ...serviceIssues, ...assignmentProblems].map(
          (issue) =>
            actor.permissions.includes("admin") ? issue : publicIssue(issue),
        ),
        userTasks: (await listTasks(tx))
          .filter(
            (task) => task.instanceId === record.id && task.state === "open",
          )
          .map((task) => taskSummary(task, actor)),
        serviceTasks: services.map(serviceExecutionView),
      };
    });
  }
}
