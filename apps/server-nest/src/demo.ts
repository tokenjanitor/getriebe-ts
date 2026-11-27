import { readFile } from "node:fs/promises";
import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import { compareNumbers, decodeProcessValue } from "@getriebe/process-values";
import { StartupConfigurationError } from "./auth/bootstrap.ts";
import type { ModelRegistryConfiguration } from "./models/registry.ts";
import { bindModelRoles, inspectModel } from "./models/validation.ts";
import { recordDeployment } from "./models/versions.ts";
import { defineServiceHandler } from "./services/handlers.ts";

const zero = decodeProcessValue("decimal", "0");
const limit = decodeProcessValue("decimal", "10000");

export const demoServiceHandlers = new Map([
  [
    "check-amount",
    defineServiceHandler(
      { inputs: { amount: "decimal" }, outputs: { eligible: "boolean" } },
      ({ amount }) => ({
        eligible: {
          kind: "boolean",
          value:
            compareNumbers(amount, zero) > 0 &&
            compareNumbers(amount, limit) <= 0,
        },
      }),
    ),
  ],
]);

const examples = ["order-approval.bpmn", "parallel-review.bpmn"] as const;
const bootstrapKey = "demo-models-installed";

async function installed(tx: StorageTransaction): Promise<boolean> {
  return (await tx.get("server", bootstrapKey)) === true;
}

export async function bootstrapDemoModels(
  persistence: Persistence,
  registry: ModelRegistryConfiguration,
): Promise<void> {
  if (await persistence.transaction(installed)) return;

  const models = await Promise.all(
    examples.map(async (filename) => {
      let xml: string;
      try {
        xml = await readFile(
          new URL(`../examples/${filename}`, import.meta.url),
          "utf8",
        );
      } catch {
        throw new StartupConfigurationError(
          `Could not read demo model ${filename}`,
        );
      }
      return {
        filename,
        inspection: inspectModel(
          xml,
          registry.availableCapabilities,
          registry.behaviorLimits,
        ),
      };
    }),
  );

  await persistence.transaction(async (tx) => {
    if (await installed(tx)) return;
    for (const { filename, inspection } of models) {
      if (inspection.status !== "imported") {
        throw new StartupConfigurationError(
          `Demo model ${filename} could not be imported`,
        );
      }
      const { validation, roleBindings } = await bindModelRoles(
        tx,
        inspection,
        registry.serviceHandlerContracts,
      );
      if (!validation.deployable) {
        const errors = validation.diagnostics
          .filter(({ severity }) => severity === "error")
          .map(({ code }) => code)
          .join(", ");
        throw new StartupConfigurationError(
          `Demo model ${filename} did not pass deployment checks: ${errors}`,
        );
      }
      await recordDeployment(tx, inspection.model, validation, roleBindings);
    }
    await tx.put("server", bootstrapKey, true);
  });
}
