import { Schema } from "effect";
import { ServiceExecutionBody, TaskSummaryBody } from "./task-schemas.ts";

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

const instanceFields = {
  id: Schema.String,
  modelId: Schema.String,
  versionId: Schema.String,
  status: Schema.Literals(["active", "completed"]),
  createdAt: Schema.String,
};

export const instanceSummaryBody = Schema.Struct(instanceFields);

export const processData = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Boolean]),
);

export const instanceDetailBody = Schema.Struct({
  ...instanceFields,
  data: processData,
  issues: Schema.Array(instanceIssue),
  userTasks: Schema.Array(TaskSummaryBody),
  serviceTasks: Schema.Array(ServiceExecutionBody),
});
