import type { InstanceIssue } from "../instances/repository.ts";
import {
  currentAttempt,
  type ServiceAttempt,
  type ServiceExecution,
} from "./repository.ts";

export function serviceExecutionView(execution: ServiceExecution) {
  const state = currentAttempt(execution).state;
  return {
    id: execution.id,
    instanceId: execution.instanceId,
    versionId: execution.versionId,
    bpmnElementId: execution.bpmnElementId,
    handler: execution.handler,
    state: state === "pending" ? "waiting" : state,
    attempts: execution.attempts.map(
      ({ id, state, createdAt, startedAt, endedAt }) => ({
        id,
        state,
        createdAt,
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(endedAt === undefined ? {} : { endedAt }),
      }),
    ),
  };
}

export function serviceAttemptView(attempt: ServiceAttempt) {
  const { capturedVersion: _internalVersion, ...view } = attempt;
  return view;
}

export function serviceIssue(
  execution: ServiceExecution,
): InstanceIssue | undefined {
  const attempt = currentAttempt(execution);
  if (
    attempt.state !== "failed" &&
    attempt.state !== "conflict" &&
    attempt.state !== "unknown"
  )
    return;
  const finding = attempt.diagnostics.at(-1);
  if (!finding) return;
  return {
    type: `https://tokenjanitor.github.io/getriebe/problems/${finding.code}`,
    title: finding.message,
    bpmnElementId: execution.bpmnElementId,
    serviceExecutionId: execution.id,
  };
}
