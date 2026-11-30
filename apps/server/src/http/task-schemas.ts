import { Schema } from "effect";

const person = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
});

export const wireData = Schema.Record(
  Schema.String,
  Schema.Union([
    Schema.String,
    Schema.Boolean,
    Schema.Array(Schema.String),
    Schema.Array(Schema.Boolean),
  ]),
);

const resultSchema = Schema.Struct({
  $schema: Schema.String,
  type: Schema.String,
  properties: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.String,
      items: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
      "x-getriebe-type": Schema.optionalKey(Schema.String),
    }),
  ),
  required: Schema.Array(Schema.String),
  additionalProperties: Schema.Boolean,
});

export const TaskAttemptBody = Schema.Struct({
  id: Schema.String,
  taskId: Schema.String,
  versionId: Schema.String,
  inputs: wireData,
  state: Schema.Literals(["current", "completed", "superseded", "withdrawn"]),
  resultSchema,
  result: Schema.optionalKey(wireData),
});

export const scopePath = Schema.optionalKey(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      bpmnElementId: Schema.String,
      targetVersionId: Schema.optionalKey(Schema.String),
    }),
  ),
);

const taskSummaryFields = {
  id: Schema.String,
  instanceId: Schema.String,
  modelId: Schema.String,
  versionId: Schema.String,
  bpmnElementId: Schema.String,
  scopePath,
  state: Schema.Literals(["open", "completed", "withdrawn"]),
  createdAt: Schema.String,
  dueAt: Schema.optionalKey(Schema.String),
  multiInstance: Schema.optionalKey(
    Schema.Struct({
      roundId: Schema.String,
      index: Schema.Number,
      item: Schema.String,
    }),
  ),
  role: Schema.optionalKey(
    Schema.Struct({
      key: Schema.String,
      name: Schema.String,
    }),
  ),
  assignee: Schema.optionalKey(person),
  actions: Schema.Array(
    Schema.Literals(["claim", "release", "complete", "start_attempt"]),
  ),
};

export const TaskSummaryBody = Schema.Struct(taskSummaryFields);

export const TaskDetailBody = Schema.Struct({
  ...taskSummaryFields,
  currentAttempt: Schema.optionalKey(TaskAttemptBody),
  result: Schema.optionalKey(wireData),
});

const taskEventFields = {
  sequence: Schema.Number,
  at: Schema.String,
  event: Schema.Literals([
    "created",
    "claimed",
    "released",
    "completed",
    "withdrawn",
    "data_conflict",
    "attempt_started",
  ]),
  reason: Schema.optionalKey(
    Schema.Literals([
      "manual",
      "role_revoked",
      "user_deactivated",
      "completion_condition",
    ]),
  ),
  triggerActivityId: Schema.optionalKey(Schema.String),
  recipient: Schema.optionalKey(person),
  attemptId: Schema.optionalKey(Schema.String),
  dueAt: Schema.optionalKey(Schema.String),
  activityId: Schema.optionalKey(Schema.String),
  taskId: Schema.optionalKey(Schema.String),
  boundaryEventId: Schema.optionalKey(Schema.String),
  terminateEventId: Schema.optionalKey(Schema.String),
  errorEventId: Schema.optionalKey(Schema.String),
  scopePath,
  result: Schema.optionalKey(wireData),
};

export const TaskEventBody = Schema.Union([
  Schema.Struct({
    ...taskEventFields,
    origin: Schema.Literal("user"),
    actor: person,
  }),
  Schema.Struct({
    ...taskEventFields,
    origin: Schema.Literal("system"),
    causedBy: Schema.optionalKey(person),
  }),
]);

const serviceAttemptFields = {
  id: Schema.String,
  state: Schema.Literals([
    "pending",
    "running",
    "completed",
    "faulted",
    "failed",
    "conflict",
    "unknown",
    "withdrawn",
  ]),
  createdAt: Schema.String,
  startedAt: Schema.optionalKey(Schema.String),
  endedAt: Schema.optionalKey(Schema.String),
  terminateEventId: Schema.optionalKey(Schema.String),
  errorEventId: Schema.optionalKey(Schema.String),
  boundaryEventId: Schema.optionalKey(Schema.String),
  faultCode: Schema.optionalKey(Schema.String),
};

export const ServiceExecutionBody = Schema.Struct({
  id: Schema.String,
  instanceId: Schema.String,
  versionId: Schema.String,
  bpmnElementId: Schema.String,
  scopePath,
  handler: Schema.String,
  state: Schema.Literals([
    "waiting",
    "running",
    "completed",
    "faulted",
    "failed",
    "conflict",
    "unknown",
    "withdrawn",
  ]),
  attempts: Schema.Array(Schema.Struct(serviceAttemptFields)),
});

export const ServiceAttemptBody = Schema.Struct({
  ...serviceAttemptFields,
  executionId: Schema.String,
  versionId: Schema.String,
  inputs: wireData,
  requestedBy: Schema.optionalKey(person),
  diagnostics: Schema.Array(
    Schema.Struct({
      severity: Schema.Literals(["warning", "error"]),
      code: Schema.String,
      message: Schema.String,
    }),
  ),
  result: Schema.optionalKey(wireData),
});
