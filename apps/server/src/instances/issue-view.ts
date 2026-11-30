import type { InstanceIssue, ProcessInstance } from "./repository.ts";

const prefix = "https://tokenjanitor.github.io/getriebe/problems/";
export const completionConditionProblem =
  "multi-instance-completion-condition-error";
export const completionConditionProblemType =
  prefix + completionConditionProblem;
export const completionConditionProblemTitle =
  "Multi-Instance completion condition evaluation failed";

const workflowTitles: Readonly<Record<string, string>> = {
  [`${prefix}unhandled-bpmn-error`]: "Unhandled BPMN Error",
  [`${prefix}deadlock`]: "Workflow is blocked",
  [`${prefix}firing-rejected`]: "Workflow transition was not applied",
  [`${prefix}no-matching-route`]: "No exclusive branch matched",
  [`${prefix}condition-error`]: "Condition evaluation failed",
  [completionConditionProblemType]: completionConditionProblemTitle,
  [`${prefix}invalid-decision-input`]: "Decision evaluation failed",
  [`${prefix}script-task-error`]: "Script evaluation failed",
  [`${prefix}invalid-call-input`]: "Invalid Call Activity input",
  [`${prefix}invalid-call-output`]: "Invalid Call Activity output",
  [`${prefix}invalid-multi-instance-input`]:
    "Invalid input for a parallel Multi-Instance User Task",
};

export function publicIssue(issue: InstanceIssue): InstanceIssue {
  const assignment = issue.type === `${prefix}invalid-task-recipient`;
  const workflowTitle = workflowTitles[issue.type];
  const title = assignment
    ? issue.serviceExecutionId === undefined
      ? "A task recipient could not be resolved"
      : "A task recipient could not be resolved; a service may have had an external effect"
    : (workflowTitle ??
      (issue.type === `${prefix}service-outcome-unknown` ||
      issue.type === `${prefix}external-effect-possible`
        ? "The service outcome is unknown; an external action may have occurred"
        : "A service task needs attention"));
  return {
    type:
      assignment || workflowTitle !== undefined
        ? issue.type
        : `${prefix}service-needs-attention`,
    title,
    ...((issue.type === `${prefix}unhandled-bpmn-error` ||
      issue.type === completionConditionProblemType ||
      issue.type === `${prefix}invalid-multi-instance-input` ||
      issue.type === `${prefix}invalid-decision-input` ||
      issue.type === `${prefix}script-task-error`) &&
    issue.detail !== undefined
      ? { detail: issue.detail }
      : {}),
    ...(issue.bpmnElementId === undefined
      ? {}
      : { bpmnElementId: issue.bpmnElementId }),
    ...(issue.taskId === undefined ? {} : { taskId: issue.taskId }),
    ...(issue.attemptId === undefined ? {} : { attemptId: issue.attemptId }),
    ...(issue.serviceExecutionId === undefined
      ? {}
      : { serviceExecutionId: issue.serviceExecutionId }),
    ...(issue.lastOccurredAt === undefined
      ? {}
      : { lastOccurredAt: issue.lastOccurredAt }),
  };
}

export function problemSummary(
  instance: ProcessInstance,
  issue: InstanceIssue,
  source: string,
  sourceId: string,
) {
  const safe = publicIssue(issue);
  const modeledError =
    issue.type === `${prefix}unhandled-bpmn-error`
      ? instance.modeledErrors?.findLast((event) => event.handler === undefined)
      : undefined;
  return {
    id: `${instance.id}/${source}/${sourceId}`,
    instanceId: instance.id,
    modelId: instance.modelId,
    versionId: instance.versionId,
    ...safe,
    ...(modeledError === undefined ? {} : { modeledError }),
  };
}
