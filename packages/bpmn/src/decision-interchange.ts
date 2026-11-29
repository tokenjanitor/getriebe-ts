import { DmnModdle } from "dmn-moddle";
import type { BpmnDiagnostic, BpmnNode } from "./model.js";

const moddle = new DmnModdle();

export async function checkDecisionInterchange(
  nodes: Iterable<BpmnNode>,
): Promise<readonly BpmnDiagnostic[]> {
  const diagnostics: BpmnDiagnostic[] = [];
  for (const node of nodes) {
    if (node.kind !== "businessRuleTask") continue;
    try {
      const { warnings } = await moddle.fromXML(
        node.decision.xml,
        "dmn:Definitions",
        {
          lax: false,
        },
      );
      if (warnings.length === 0) continue;
    } catch {
      // Use the same diagnostic for rejected XML and incomplete imports.
    }
    diagnostics.push({
      severity: "error",
      code: "invalid-decision-table",
      message: "Embedded XML could not be loaded as DMN 1.3",
      elementId: node.id,
    });
  }
  return diagnostics;
}
