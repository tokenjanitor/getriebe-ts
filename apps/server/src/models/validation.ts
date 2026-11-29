import {
  type BpmnCapability,
  type BpmnDiagnostic,
  type BpmnModel,
  bpmnNodes,
  importBpmn,
} from "@getriebe/bpmn";
import {
  type BehavioralCheck,
  type BehaviorLimits,
  checkerVersion,
  checkModelBehavior,
  deploymentDecision,
} from "@getriebe/model-check";
import { Effect } from "effect";
import { getRole } from "../auth/roles.ts";
import type { StorageTransaction } from "../persistence/transactions.ts";
import { matchesPorts, type ServiceContract } from "../services/handlers.ts";

type Diagnostic = {
  readonly severity: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
  readonly elementId?: string;
  readonly scopeId?: string;
  readonly line?: number;
  readonly column?: number;
};

export interface ModelValidationReport {
  readonly deployable: boolean;
  readonly checkerVersion: string;
  readonly structure: "valid" | "invalid" | "unknown";
  readonly diagnostics: readonly Diagnostic[];
  readonly behavioralChecks: readonly BehavioralCheck[];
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

export function inspectModel(
  xml: string,
  availableCapabilities: ReadonlySet<BpmnCapability>,
  limits?: Partial<BehaviorLimits>,
): ModelInspection {
  const imported = importBpmn(xml);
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
  const behavior = checkModelBehavior(imported.model, limits);
  const policy = deploymentDecision("valid", behavior);
  const unavailable: Diagnostic[] = imported.model.requiredCapabilities
    .filter((capability) => !availableCapabilities.has(capability))
    .map((capability) => ({
      severity: "error",
      code: "missing-capability",
      message: `Configured runtime lacks ${capability}`,
      elementId: imported.model.processId,
    }));

  const unsupported = [];
  if (imported.model.requiredCapabilities.includes("embedded-subprocess")) {
    for (const node of bpmnNodes(imported.model)) {
      if (
        node.kind === "subProcess" &&
        Object.keys(node.scope.fields).length !== 0
      )
        unsupported.push({
          severity: "error" as const,
          code: "unsupported-subprocess-local-data",
          message: "Local Sub-Process data is unavailable in this runtime",
          elementId: node.id,
          scopeId: node.id,
        });
      if (node.kind === "userTask" && node.multiInstance !== undefined)
        unsupported.push({
          severity: "error" as const,
          code: "unsupported-subprocess-multi-instance-combination",
          message:
            "Parallel Multi-Instance and embedded Sub-Processes cannot be combined in this runtime",
          elementId: node.id,
        });
    }
  }
  return {
    status: "imported",
    model: imported.model,
    report: {
      deployable:
        policy.deployable &&
        unavailable.length === 0 &&
        unsupported.length === 0,
      diagnostics: [...unavailable, ...unsupported, ...policy.diagnostics],
      checkerVersion: behavior.checkerVersion,
      structure: "valid",
      behavioralChecks: behavior.behavioralChecks,
    },
  };
}

export const bindModelRoles = Effect.fn("Models.bindRoles")(function* (
  tx: StorageTransaction,
  inspection: Extract<ModelInspection, { status: "imported" }>,
  handlers: ReadonlyMap<string, ServiceContract>,
) {
  const diagnostics = [...inspection.report.diagnostics];
  const resolved = new Map<string, ModelRoleBinding>();
  for (const node of bpmnNodes(inspection.model)) {
    if (node.kind === "userTask") {
      const resourceIds =
        node.multiInstance === undefined
          ? node.resourceId === undefined
            ? []
            : [node.resourceId]
          : Object.values(node.multiInstance.roleByItem);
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
    if (node.kind === "serviceTask") {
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
