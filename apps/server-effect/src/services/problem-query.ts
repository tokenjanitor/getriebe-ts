import type { StorageTransaction } from "@getriebe/persistence";
import { Effect } from "effect";
import { assignmentIssues } from "../instances/assignment-issues.ts";
import { problemSummary } from "../instances/issue-view.ts";
import { listProcessInstances } from "../instances/repository.ts";
import { storageOperation } from "../persistence/transactions.ts";
import { serviceIssue } from "./presentation.ts";
import { listServiceExecutions } from "./repository.ts";

export const listProblems = Effect.fn("Runtime.listProblems")(function* (
  tx: StorageTransaction,
) {
  const instances = yield* storageOperation(() => listProcessInstances(tx));
  const services = yield* storageOperation(() => listServiceExecutions(tx));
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
    const assignments = yield* storageOperation(() =>
      assignmentIssues(tx, instance.id),
    );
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
  return items;
});
