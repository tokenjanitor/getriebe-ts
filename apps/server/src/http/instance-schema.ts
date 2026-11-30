import { Schema } from "effect";
import {
  ServiceExecutionBody,
  scopePath,
  TaskSummaryBody,
  wireData,
} from "./task-schemas.ts";

export const publicIssueFields = {
  type: Schema.String,
  title: Schema.String,
  lastOccurredAt: Schema.optionalKey(Schema.String),
  bpmnElementId: Schema.optionalKey(Schema.String),
  taskId: Schema.optionalKey(Schema.String),
  attemptId: Schema.optionalKey(Schema.String),
  serviceExecutionId: Schema.optionalKey(Schema.String),
};

const instanceIssue = Schema.Struct({
  ...publicIssueFields,
  detail: Schema.optionalKey(Schema.String),
});

export const modeledErrorBody = Schema.Struct({
  at: Schema.String,
  errorCode: Schema.String,
  source: Schema.Struct({
    bpmnElementId: Schema.String,
    versionId: Schema.String,
    serviceExecutionId: Schema.optionalKey(Schema.String),
    serviceAttemptId: Schema.optionalKey(Schema.String),
  }),
  scopePath,
  handler: Schema.optionalKey(
    Schema.Struct({
      bpmnElementId: Schema.String,
      versionId: Schema.String,
      callExecutionId: Schema.optionalKey(Schema.String),
      serviceActivityId: Schema.optionalKey(Schema.String),
    }),
  ),
});

const instanceFields = {
  id: Schema.String,
  modelId: Schema.String,
  versionId: Schema.String,
  status: Schema.Literals(["active", "completed", "failed"]),
  createdAt: Schema.String,
};

export const instanceSummaryBody = Schema.Struct(instanceFields);

export const processData = wireData;

const decisionEventBody = Schema.Struct({
  executionId: Schema.String,
  bpmnElementId: Schema.String,
  decisionTableId: Schema.String,
  ruleId: Schema.String,
  at: Schema.String,
  scopePath: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        bpmnElementId: Schema.String,
        targetVersionId: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const messageDispatchSummary = Schema.Struct({
  id: Schema.String,
  messageId: Schema.String,
  status: Schema.String,
  attempt: Schema.Int,
  correlation: Schema.optionalKey(Schema.String),
  resolution: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(["message", "timeout", "cancelled"]),
      at: Schema.String,
      activityId: Schema.optionalKey(Schema.String),
    }),
  ),
  reply: Schema.optionalKey(
    Schema.Struct({
      status: Schema.String,
      receivedAt: Schema.String,
    }),
  ),
});
export const instanceDetailBody = Schema.Struct({
  ...instanceFields,
  data: processData,
  issues: Schema.Array(instanceIssue),
  userTasks: Schema.Array(TaskSummaryBody),
  serviceTasks: Schema.Array(ServiceExecutionBody),
  messageDispatches: Schema.optionalKey(Schema.Array(messageDispatchSummary)),
  decisionHistory: Schema.optionalKey(Schema.Array(decisionEventBody)),
  reminderHistory: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        bpmnElementId: Schema.String,
        activityId: Schema.String,
        versionId: Schema.String,
        dueAt: Schema.String,
        firedAt: Schema.String,
        scopePath,
      }),
    ),
  ),
  modeledErrors: Schema.optionalKey(Schema.Array(modeledErrorBody)),
  callHistory: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        event: Schema.Literals(["started", "returned", "withdrawn"]),
        executionId: Schema.String,
        bpmnElementId: Schema.String,
        callerVersionId: Schema.String,
        targetVersionId: Schema.String,
        parentExecutionId: Schema.optionalKey(Schema.String),
        at: Schema.String,
      }),
    ),
  ),
});
