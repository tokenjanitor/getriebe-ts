import type { InstanceIssue } from "../instances/repository.ts";
import {
  currentAttempt,
  type ServiceAttempt,
  type ServiceExecution,
} from "./repository.ts";

const safeDiagnostics: Readonly<Record<string, string>> = {
  "service-handler-failed": "The service handler reported a technical failure",
  "invalid-service-result": "The service returned an invalid result",
  "undeclared-service-fault":
    "The Service Task Operation does not declare the reported fault",
  "service-handler-unavailable": "The service handler is unavailable",
  "service-connector-connection": "The connector connection is unavailable",
  "service-connector-transport": "The connector request did not complete",
  "service-connector-http":
    "The connector received an unsuccessful HTTP status",
  "service-connector-response": "The connector response was invalid",
  "unknown-service-connector": "The connector is unavailable",
  "unknown-connector-connection": "The connector connection is unavailable",
  "invalid-connector-ports": "The connector port types are unsupported",
  "invalid-connector-setting": "The connector configuration is invalid",
  "service-not-active": "The service task is no longer active",
  "service-storage-conflict": "The service result could not be saved",
  "external-effect-possible":
    "A previous attempt may already have affected an external system",
  "service-data-conflict": "Process data changed after the attempt started",
  "service-outcome-unknown":
    "The service outcome is unknown; an external action may have occurred",
};

export function serviceExecutionView(execution: ServiceExecution) {
  const state = currentAttempt(execution).state;
  return {
    id: execution.id,
    instanceId: execution.instanceId,
    versionId: execution.versionId,
    bpmnElementId: execution.bpmnElementId,
    ...(execution.scopePath === undefined
      ? {}
      : { scopePath: execution.scopePath }),
    handler: execution.handler,
    state: state === "pending" ? ("waiting" as const) : state,
    attempts: execution.attempts.map(
      ({
        id,
        state,
        createdAt,
        startedAt,
        endedAt,
        terminateEventId,
        errorEventId,
        boundaryEventId,
        faultCode,
      }) => ({
        id,
        state,
        createdAt,
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(endedAt === undefined ? {} : { endedAt }),
        ...(errorEventId === undefined ? {} : { errorEventId }),
        ...(terminateEventId === undefined ? {} : { terminateEventId }),
        ...(boundaryEventId === undefined ? {} : { boundaryEventId }),
        ...(faultCode === undefined ? {} : { faultCode }),
      }),
    ),
  };
}

export function serviceAttemptView(
  attempt: ServiceAttempt,
  includeDiagnostics = true,
) {
  const {
    capturedVersion: _internalVersion,
    capturedInputVersion: _internalInputVersion,
    ...view
  } = attempt;
  return includeDiagnostics
    ? view
    : {
        ...view,
        diagnostics: attempt.diagnostics.map(({ severity, code }) => ({
          severity,
          code: Object.hasOwn(safeDiagnostics, code)
            ? code
            : "service-needs-attention",
          message: safeDiagnostics[code] ?? "A service task needs attention",
        })),
      };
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
  return {
    type: `https://tokenjanitor.github.io/getriebe/problems/${finding?.code ?? "service-needs-attention"}`,
    title: finding?.message ?? "A service task needs attention",
    lastOccurredAt: attempt.endedAt ?? attempt.createdAt,
    bpmnElementId: execution.bpmnElementId,
    serviceExecutionId: execution.id,
  };
}
