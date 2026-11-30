import { fileURLToPath } from "node:url";
import { compareNumbers, decodeProcessValue } from "@getriebe/process-values";
import { Effect, FileSystem } from "effect";
import { StartupConfigurationError } from "./auth/bootstrap.ts";
import type { ModelRegistryConfiguration } from "./http/models.ts";
import { bindModelRoles, inspectModel } from "./models/validation.ts";
import { recordDeployment } from "./models/versions.ts";
import type { TransactionService } from "./persistence/transactions.ts";
import { defineServiceHandler } from "./services/handlers.ts";

const zero = decodeProcessValue("decimal", "0");
const limit = decodeProcessValue("decimal", "10000");

export const demoServiceHandlers = new Map([
  [
    "send-confirmation-reminder",
    defineServiceHandler({ inputs: {}, outputs: {} }, () => ({})),
  ],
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
  [
    "all-reviews-approved",
    defineServiceHandler(
      { inputs: { votes: "boolean-list" }, outputs: { approved: "boolean" } },
      ({ votes }) => ({
        approved: {
          kind: "boolean",
          value: votes.value.length > 0 && votes.value.every((vote) => vote),
        },
      }),
    ),
  ],
]);

const examples = ["order-approval.bpmn", "parallel-review.bpmn"] as const;
const bootstrapKey = "demo-models-installed";

export const bootstrapDemoModels = Effect.fn("Server.bootstrapDemoModels")(
  function* (
    transactions: TransactionService,
    registry: ModelRegistryConfiguration,
  ) {
    const installed = transactions.run((tx) =>
      tx
        .get("server", bootstrapKey)
        .pipe(Effect.map((value) => value === true)),
    );
    if (yield* installed) return;

    const filesystem = yield* FileSystem.FileSystem;
    const models = yield* Effect.forEach(
      examples,
      Effect.fnUntraced(function* (filename) {
        const xml = yield* filesystem
          .readFileString(
            fileURLToPath(new URL(`../examples/${filename}`, import.meta.url)),
          )
          .pipe(
            Effect.mapError(
              () =>
                new StartupConfigurationError(
                  `Could not read demo model ${filename}`,
                ),
            ),
          );
        return {
          filename,
          inspection: yield* Effect.promise(() =>
            inspectModel(
              xml,
              registry.availableCapabilities,
              registry.behaviorLimits,
              registry.javascriptEvaluator,
            ),
          ),
        };
      }),
      { concurrency: "unbounded" },
    );

    yield* transactions.run((tx) =>
      Effect.gen(function* () {
        if ((yield* tx.get("server", bootstrapKey)) === true) return;

        for (const { filename, inspection } of models) {
          if (inspection.status !== "imported")
            return yield* Effect.fail(
              new StartupConfigurationError(
                `Demo model ${filename} could not be imported`,
              ),
            );
          const { validation, roleBindings } = yield* bindModelRoles(
            tx,
            inspection,
            registry.serviceHandlerContracts,
            registry.connectors,
          );
          if (!validation.deployable) {
            const errors = validation.diagnostics
              .filter(({ severity }) => severity === "error")
              .map(({ code }) => code)
              .join(", ");
            return yield* Effect.fail(
              new StartupConfigurationError(
                `Demo model ${filename} did not pass deployment checks: ${errors}`,
              ),
            );
          }
          yield* recordDeployment(
            tx,
            inspection.model,
            validation,
            roleBindings,
          );
        }
        yield* tx.put("server", bootstrapKey, true);
      }),
    );
  },
);
