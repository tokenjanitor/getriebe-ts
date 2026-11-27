import type { Persistence } from "@getriebe/persistence";
import type { FastifyInstance } from "fastify";
import { assignmentIssues } from "../instances/assignment-issues.ts";
import { problemSummary } from "../instances/issue-view.ts";
import { listProcessInstances } from "../instances/repository.ts";
import { serviceIssue } from "../services/presentation.ts";
import { listServiceExecutions } from "../services/repository.ts";
import { requireActor } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem } from "./problems.ts";

export function registerAdminProblemRoutes(
  app: FastifyInstance,
  persistence: Persistence,
): void {
  app.get<{ Querystring: PageQuery }>(
    "/api/v1/admin/problems",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return persistence.transaction(async (tx) => {
        const actor = await requireActor(tx, request);
        if (!actor.permissions.includes("admin"))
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
              items.push(
                problemSummary(instance, issue, "service", service.id),
              );
          }
        }
        return paginate(
          "admin-problems",
          items,
          (item) => item.id,
          request.query,
        );
      });
    },
  );
}
