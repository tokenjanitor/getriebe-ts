import type { Persistence } from "@getriebe/persistence";
import { Inject, Injectable } from "@nestjs/common";
import type { SessionActor } from "../auth/accounts.ts";
import { requireActor } from "../auth/identity.ts";
import { type PageQuery, paginate } from "../http/pagination.ts";
import { HttpProblem } from "../http/problems.ts";
import { assignmentIssues } from "../instances/assignment-issues.ts";
import { problemSummary } from "../instances/issue-view.ts";
import { listProcessInstances } from "../instances/repository.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import { serviceIssue } from "./presentation.ts";
import { listServiceExecutions } from "./repository.ts";

@Injectable()
export class AdminProblemsService {
  private readonly persistence: Persistence;

  constructor(@Inject(serverRuntime) runtime: ServerRuntime) {
    this.persistence = runtime.persistence;
  }

  list(actor: SessionActor | undefined, query: PageQuery) {
    return this.persistence.transaction(async (tx) => {
      const account = await requireActor(tx, actor);
      if (!account.permissions.includes("admin"))
        throw new HttpProblem(
          403,
          "forbidden",
          "Administrator permission required",
        );

      const instances = await listProcessInstances(tx);
      const services = await listServiceExecutions(tx);
      const items = [];
      for (const instance of instances) {
        for (const [index, issue] of instance.issues.entries())
          items.push(
            problemSummary(
              instance,
              issue,
              "workflow",
              `${issue.bpmnElementId ?? "process"}:${issue.type}:${index}`,
            ),
          );
        const assignments = await assignmentIssues(tx, instance.id);
        for (const issue of assignments)
          items.push(
            problemSummary(
              instance,
              issue,
              "assignment",
              issue.taskId !== undefined
                ? `user:${issue.taskId}`
                : `service:${issue.serviceExecutionId ?? issue.bpmnElementId ?? "process"}`,
            ),
          );
        for (const service of services.filter(
          (entry) => entry.instanceId === instance.id,
        )) {
          const issue = serviceIssue(service);
          const currentAttemptId = service.attempts.at(-1)?.id;
          const represented = assignments.some(
            (entry) =>
              entry.serviceExecutionId === service.id &&
              entry.attemptId === currentAttemptId,
          );
          if (issue !== undefined && !represented)
            items.push(problemSummary(instance, issue, "service", service.id));
        }
      }
      return paginate("admin-problems", items, (item) => item.id, query);
    });
  }
}
