import {
  type BpmnCapability,
  type BpmnDiagnostic,
  type BpmnModel,
  bpmnNodes,
  checkDecisionInterchange,
  importBpmn,
  nodeUsesCapability,
} from "@getriebe/bpmn";
import {
  type BehavioralCheck,
  type BehaviorLimits,
  checkerVersion,
  checkModelBehavior,
  deploymentDecision,
} from "@getriebe/model-check";
import type { ScriptEvaluator } from "@getriebe/workflow";
import { Effect } from "effect";
import { getRole } from "../auth/roles.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import {
  checkConnector,
  type ServiceConnector,
} from "../services/connectors.ts";
import { matchesPorts, type ServiceContract } from "../services/handlers.ts";

type Diagnostic = {
  readonly severity: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
  readonly elementId?: string;
  readonly scopeId?: string;
  readonly modelVersionId?: string;
  readonly scopeVersionId?: string;
  readonly line?: number;
  readonly column?: number;
};

export interface ModelValidationReport {
  readonly deployable: boolean;
  readonly checkerVersion: string;
  readonly structure: "valid" | "invalid" | "unknown";
  readonly diagnostics: readonly Diagnostic[];
  readonly behavioralChecks: readonly BehavioralCheck[];
  readonly behaviorTargetVersionIds?: readonly string[];
}

export interface ModelRoleBinding {
  readonly bpmnResourceId: string;
  readonly roleKey: string;
  readonly roleName: string;
}

export type ModelInspection =
  | {
      readonly status: "imported";
      readonly model: BpmnModel;
      readonly report: ModelValidationReport;
    }
  | {
      readonly status: "rejected";
      readonly malformed: boolean;
      readonly report: ModelValidationReport;
    };

function malformedXml(diagnostics: readonly BpmnDiagnostic[]): boolean {
  return diagnostics.some(
    ({ code }) => code === "invalid-xml" || code === "xml-doctype",
  );
}

export async function inspectModel(
  xml: string,
  availableCapabilities: ReadonlySet<BpmnCapability>,
  limits?: Partial<BehaviorLimits>,
  javascriptEvaluator?: ScriptEvaluator,
  schemaFiles?: Readonly<Record<string, string>>,
): Promise<ModelInspection> {
  const imported = importBpmn(xml, {
    ...(schemaFiles === undefined ? {} : { schemaFiles }),
    scriptEvaluators:
      javascriptEvaluator === undefined ? [] : [javascriptEvaluator],
  });
  if (imported.status === "invalid") {
    return {
      status: "rejected",
      malformed: malformedXml(imported.diagnostics),
      report: {
        deployable: false,
        checkerVersion,
        structure: imported.diagnostics.every(
          ({ code }) => code === "structure-check-unknown",
        )
          ? "unknown"
          : "invalid",
        diagnostics: imported.diagnostics,
        behavioralChecks: [],
      },
    };
  }
  const interchange = await checkDecisionInterchange(bpmnNodes(imported.model));
  const behavior = imported.model.requiredCapabilities.includes("call-activity")
    ? undefined
    : checkModelBehavior(imported.model, limits);
  const policy =
    behavior === undefined ? undefined : deploymentDecision("valid", behavior);
  const unavailable: Diagnostic[] = imported.model.requiredCapabilities
    .filter((capability) => !availableCapabilities.has(capability))
    .flatMap((capability): Diagnostic[] => {
      const ids = [...bpmnNodes(imported.model)]
        .filter((node) => nodeUsesCapability(node, capability))
        .map(({ id }) => id);
      return (ids.length === 0 ? [imported.model.processId] : ids).map(
        (elementId) => ({
          severity: "error",
          code: "missing-capability",
          message: `Configured runtime lacks ${capability}`,
          elementId,
        }),
      );
    });

  return {
    status: "imported",
    model: imported.model,
    report: {
      deployable:
        (policy?.deployable ?? true) &&
        unavailable.length === 0 &&
        interchange.length === 0,
      diagnostics: [
        ...unavailable,
        ...interchange,
        ...(policy?.diagnostics ?? []),
      ],
      checkerVersion,
      structure: "valid",
      behavioralChecks: behavior?.behavioralChecks ?? [],
    },
  };
}

export const bindModelRoles = Effect.fn("Models.bindRoles")(function* (
  tx: StorageTransaction,
  inspection: Extract<ModelInspection, { status: "imported" }>,
  handlers: ReadonlyMap<string, ServiceContract>,
  connectors: ReadonlyMap<string, ServiceConnector>,
) {
  const diagnostics = [...inspection.report.diagnostics];
  const resolved = new Map<string, ModelRoleBinding>();
  for (const node of bpmnNodes(inspection.model)) {
    if (node.kind === "userTask") {
      const resourceId = node.multiInstance?.resourceId ?? node.resourceId;
      const resourceIds =
        resourceId === undefined
          ? Object.values(node.multiInstance?.roleByItem ?? {})
          : [resourceId];
      for (const resourceId of new Set(resourceIds)) {
        if (resolved.has(resourceId)) continue;
        const role = yield* getRole(tx, resourceId);
        if (role === undefined) {
          diagnostics.push({
            severity: "error",
            code: "unknown-model-role",
            message: `No server role for BPMN Resource ${resourceId}`,
            elementId: node.id,
          });
        } else {
          resolved.set(resourceId, {
            bpmnResourceId: resourceId,
            roleKey: role.key,
            roleName: role.name,
          });
        }
      }
    }
    if (node.kind === "serviceTask" && node.connector !== undefined) {
      const result = checkConnector(connectors, node.connector, node);
      if ("code" in result)
        diagnostics.push({ severity: "error", elementId: node.id, ...result });
    } else if (node.kind === "serviceTask") {
      const handler = handlers.get(node.handler);
      if (!handler) {
        diagnostics.push({
          severity: "error",
          code: "unknown-service-handler",
          message: `No registered service handler named ${node.handler}`,
          elementId: node.id,
        });
      } else if (
        !matchesPorts(handler.inputs, node.inputs) ||
        !matchesPorts(handler.outputs, node.outputs)
      ) {
        diagnostics.push({
          severity: "error",
          code: "service-handler-contract-mismatch",
          message: `Declared ports do not match registered handler ${node.handler}`,
          elementId: node.id,
        });
      } else if (
        handler.faultCodes?.some(
          (code) => !node.operation?.errorCodes.includes(code),
        )
      ) {
        diagnostics.push({
          severity: "error",
          code: "service-handler-fault-mismatch",
          message:
            "The BPMN Operation must declare every fault code advertised by the handler",
          elementId: node.id,
        });
      }
    }
  }
  return {
    validation: {
      ...inspection.report,
      diagnostics,
      deployable:
        inspection.report.deployable &&
        diagnostics.every(({ severity }) => severity !== "error"),
    },
    roleBindings: [...resolved.values()],
  };
});
