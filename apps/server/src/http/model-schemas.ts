import { Schema } from "effect";
import { HttpApiSchema } from "effect/http-api";
import { connectorValueKinds } from "../services/connectors.ts";

const diagnostic = Schema.Struct({
  severity: Schema.Literals(["error", "warning", "info"]),
  code: Schema.String,
  message: Schema.String,
  elementId: Schema.optionalKey(Schema.String),
  scopeId: Schema.optionalKey(Schema.String),
  modelVersionId: Schema.optionalKey(Schema.String),
  scopeVersionId: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int),
  column: Schema.optionalKey(Schema.Int),
});

const counterexample = Schema.Struct({
  kind: Schema.Literals(["concrete", "abstract"]),
  steps: Schema.Array(
    Schema.Struct({
      elementId: Schema.String,
      scopeId: Schema.optionalKey(Schema.String),
      modelVersionId: Schema.optionalKey(Schema.String),
      scopeVersionId: Schema.optionalKey(Schema.String),
      flowId: Schema.optionalKey(Schema.String),
      outcome: Schema.optionalKey(
        Schema.Literals([
          "repeat",
          "skip",
          "no-route",
          "round-opened",
          "round-published",
          "scope-entered",
          "scope-completed",
          "error-caught",
          "error-unhandled",
        ]),
      ),
      errorCode: Schema.optionalKey(Schema.String),
      handlerElementId: Schema.optionalKey(Schema.String),
      handlerVersionId: Schema.optionalKey(Schema.String),
      reviewCount: Schema.optionalKey(Schema.Int),
      approvals: Schema.optionalKey(Schema.Int),
    }),
  ),
  elementId: Schema.optionalKey(Schema.String),
  scopeId: Schema.optionalKey(Schema.String),
  modelVersionId: Schema.optionalKey(Schema.String),
  scopeVersionId: Schema.optionalKey(Schema.String),
});

const behavioralCheck = Schema.Struct({
  property: Schema.Literals([
    "deadlock-freedom",
    "option-to-complete",
    "clean-completion",
    "element-executability",
    "xor-route-coverage",
  ]),
  result: Schema.Literals(["proven", "violated", "unknown", "not_checked"]),
  message: Schema.String,
  assumptions: Schema.Array(Schema.String),
  limits: Schema.Struct({
    maxStates: Schema.Int,
    maxTransitions: Schema.Int,
    maxLiveTokens: Schema.Int,
  }),
  counterexample: Schema.optionalKey(counterexample),
});

export const modelValidationBody = Schema.Struct({
  deployable: Schema.Boolean,
  checkerVersion: Schema.String,
  structure: Schema.Literals(["valid", "invalid", "unknown"]),
  diagnostics: Schema.Array(diagnostic),
  behavioralChecks: Schema.Array(behavioralCheck),
  behaviorTargetVersionIds: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const deploymentBody = Schema.Struct({
  id: Schema.String,
  modelId: Schema.String,
  versionId: Schema.String,
  deployedAt: Schema.String,
  versionNumber: Schema.Int,
  validation: modelValidationBody,
});

export const modelBody = Schema.Struct({
  id: Schema.String,
  bpmnIdentity: Schema.Struct({
    targetNamespace: Schema.String,
    processId: Schema.String,
  }),
  startable: Schema.Boolean,
  defaultVersionId: Schema.optionalKey(Schema.String),
});

const versionFields = {
  id: Schema.String,
  modelId: Schema.String,
  deploymentId: Schema.String,
  deployedAt: Schema.String,
  versionNumber: Schema.Int,
  archived: Schema.Boolean,
};

export const versionSummaryBody = Schema.Struct(versionFields);

const processPort = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.Literals([
    "string",
    "boolean",
    "long",
    "decimal",
    "string-list",
    "boolean-list",
  ]),
});

export const versionBody = Schema.Struct({
  ...versionFields,
  validation: modelValidationBody,
  processInterface: Schema.optionalKey(
    Schema.Struct({
      inputs: Schema.Array(processPort),
      outputs: Schema.Array(processPort),
    }),
  ),
  callBindings: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        callActivityId: Schema.String,
        targetVersionId: Schema.String,
      }),
    ),
  ),
  roleBindings: Schema.Array(
    Schema.Struct({
      bpmnResourceId: Schema.String,
      roleKey: Schema.String,
      roleName: Schema.String,
    }),
  ),
});

const modelHistoryFields = {
  id: Schema.String,
  event: Schema.Literals(["deployed", "archived", "reactivated"]),
  versionId: Schema.String,
  at: Schema.String,
};

export const modelHistoryBody = Schema.Union([
  Schema.Struct({
    ...modelHistoryFields,
    origin: Schema.Literal("user"),
    actor: Schema.Struct({ id: Schema.String, displayName: Schema.String }),
  }),
  Schema.Struct({
    ...modelHistoryFields,
    origin: Schema.Literal("system"),
  }),
]);

export const startSchemaBody = Schema.Struct({
  modelId: Schema.String,
  versionId: Schema.String,
  schema: Schema.Struct({
    $schema: Schema.String,
    type: Schema.String,
    properties: Schema.Record(
      Schema.String,
      Schema.Struct({
        type: Schema.String,
        items: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
        "x-getriebe-type": Schema.Literals([
          "string",
          "boolean",
          "long",
          "decimal",
          "string-list",
          "boolean-list",
        ]),
      }),
    ),
    required: Schema.Array(Schema.String),
    additionalProperties: Schema.Boolean,
  }),
});

export const capabilityIds = [
  "sequence",
  "message-start",
  "correlated-messages",
  "message-or-timer",
  "xor",
  "and",
  "expressions",
  "typed-data",
  "graph-loop",
  "activity-loop",
  "user-task",
  "boundary-timer",
  "non-interrupting-boundary-timer",
  "intermediate-timer",
  "subprocess-boundary-timer",
  "terminate-end",
  "parallel-multi-instance",
  "sequential-multi-instance",
  "multi-instance-fixed-role",
  "multi-instance-completion-condition",
  "embedded-subprocess",
  "call-activity",
  "bpmn-error",
  "business-rule-task",
  "script-task-expression",
  "script-task-javascript",
  "personal-assignment",
  "service-task",
  "service-operation",
  "http-service-fault",
] as const;

const connectorMetadataBody = Schema.Struct({
  id: Schema.String,
  version: Schema.String,
  label: Schema.String,
  connections: Schema.Array(Schema.String),
  settings: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      choices: Schema.optionalKey(Schema.Array(Schema.String)),
      pattern: Schema.optionalKey(Schema.String),
      hint: Schema.optionalKey(Schema.String),
    }),
  ),
  inputs: Schema.Array(Schema.Literals(connectorValueKinds)),
  outputs: Schema.Array(Schema.Literals(connectorValueKinds)),
});

export const capabilitiesBody = Schema.Struct({
  connectors: Schema.Array(connectorMetadataBody),
  implementation: Schema.Struct({
    name: Schema.String,
    version: Schema.String,
  }),
  catalog: Schema.Struct({ id: Schema.String, version: Schema.String }),
  features: Schema.Array(
    Schema.Struct({
      id: Schema.Literals(capabilityIds),
      status: Schema.Literals(["supported", "unsupported"]),
    }),
  ),
});

export const bpmnBundle = Schema.Struct({
  bpmn: Schema.String,
  schemaFiles: Schema.Record(Schema.String, Schema.String),
});

export const bpmnSubmission = [
  Schema.String.pipe(HttpApiSchema.asText({ contentType: "application/xml" })),
  bpmnBundle,
] as const;

export const bpmnResponse = HttpApiSchema.WithHeaders(
  Schema.String.pipe(
    HttpApiSchema.asText({ contentType: "application/xml; charset=utf-8" }),
  ),
  {
    "content-security-policy": Schema.Literal("sandbox"),
    "x-content-type-options": Schema.Literal("nosniff"),
  },
);
