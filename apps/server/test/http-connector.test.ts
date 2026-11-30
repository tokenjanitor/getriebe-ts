import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { makeServer, type ServiceConnector } from "@getriebe/server";
import { Effect, Exit, Scope } from "effect";
import { test, vi } from "vitest";
import { launchCli } from "../../server-test/support/cli-fixture.ts";
import {
  type HttpClient,
  json,
  signIn,
} from "../../server-test/support/http-client.ts";
import { serviceTaskModel } from "../../server-test/support/service-task-model.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import {
  inventoryProfile,
  startInventory,
} from "../examples/http-connector/inventory.ts";

const stockModel = () =>
  readFile(
    process.env.GETRIEBE_TEST_CONNECTOR_BPMN ??
      new URL(
        "../examples/http-connector/stock-reservation.bpmn",
        import.meta.url,
      ),
    "utf8",
  );

interface Instance {
  status: string;
  data: Record<string, unknown>;
  serviceTasks: readonly {
    id: string;
    bpmnElementId: string;
    attempts: readonly { id: string; state: string }[];
  }[];
}

async function provision(admin: HttpClient, xml: string) {
  const { modelId, versionId } = await json<{
    modelId: string;
    versionId: string;
  }>(await admin("POST", "/deployments", xml), 201);
  const stored = await admin("GET", `/model-versions/${versionId}/bpmn`);
  assert.equal(stored.status, 200);
  assert.equal(await stored.text(), xml);
  return async (data: object) => {
    const { id } = await json<{ id: string }>(
      await admin("POST", `/models/${modelId}/instances`, { versionId, data }),
      201,
    );
    return async () => json<Instance>(await admin("GET", `/instances/${id}`));
  };
}

durableStorageSuite("HTTP Connector", (storage) => {
  for (const environment of ["test", "production"] as const) {
    test(`the Effect CLI runs identical BPMN against the ${environment} inventory`, async (t) => {
      const secret = `local-fake-${environment}-credential`;
      const inventory = await startInventory(
        environment,
        secret,
        0,
        (sku, request, response) => {
          if (request.method === "GET" && sku === "drop-read") {
            request.socket.destroy();
            return true;
          }
          if (request.method !== "POST") return false;
          if (sku === "drop-write") {
            request.socket.destroy();
            return true;
          }
          if (sku === "redirect-write") {
            response.writeHead(307, { Location: "/api/stock" });
            response.end();
            return true;
          }
          const replies = {
            "reject-write": { status: 422, body: { debug: secret } },
            "invalid-result": {
              status: 201,
              body: { id: "bad-result", reserved: "true" },
            },
            "echo-secret": {
              status: 201,
              body: { id: `Bearer ${secret}`, reserved: true },
            },
          } as const;
          for (const [name, { status, body }] of Object.entries(replies)) {
            if (name !== sku) continue;
            response.writeHead(status, { "Content-Type": "application/json" });
            response.end(JSON.stringify(body));
            return true;
          }
          return false;
        },
      );
      t.onTestFinished(inventory.close);
      const { header, format } = inventoryProfile(environment);
      const cli = launchCli(t, await storage(t), {
        examples: false,
        httpConnections: [
          {
            name: "inventory",
            baseUrl: inventory.baseUrl,
            auth: { secretEnv: "INVENTORY_TEST_SECRET", header, format },
          },
        ],
        httpConnectionSecrets: { INVENTORY_TEST_SECRET: secret },
      });
      const admin = await signIn(await cli.origin(), "admin");
      const capabilities = await json<{
        features: readonly { id: string; status: string }[];
        connectors: readonly {
          id: string;
          version: string;
          connections: string[];
        }[];
      }>(await admin("GET", "/capabilities"));
      assert.equal(
        capabilities.features.find(({ id }) => id === "service-operation")
          ?.status,
        "unsupported",
      );
      assert.equal(capabilities.connectors.length, 1);
      assert.equal(capabilities.connectors[0]?.id, "http-rest");
      assert.equal(capabilities.connectors[0]?.version, "1");
      assert.deepEqual(capabilities.connectors[0]?.connections, ["inventory"]);
      const catalog = JSON.stringify(capabilities);
      for (const privateValue of [
        secret,
        inventory.baseUrl,
        "INVENTORY_TEST_SECRET",
        header,
      ])
        assert.ok(!catalog.includes(privateValue));

      const xml = await stockModel();
      const start = await provision(admin, xml);
      const details = await start({ productCode: "W123", quantity: "2" });
      await vi.waitFor(async () => {
        const instance = await details();
        assert.equal(instance.status, "completed");
        assert.deepEqual(instance.data, {
          productCode: "W123",
          quantity: "2",
          available: true,
          reservationId: `${environment}-W123`,
          reserved: true,
        });
        assert.deepEqual(
          instance.serviceTasks.map(({ attempts }) =>
            attempts.map(({ state }) => state),
          ),
          [["completed"], ["completed"]],
        );
      });
      assert.deepEqual(inventory.calls, [
        { method: "GET", sku: "W123" },
        { method: "POST", sku: "W123", quantity: "2" },
      ]);

      if (environment === "test") {
        const diagnostics = async (model: string) => {
          const report = await json<{
            deployable: boolean;
            diagnostics: readonly { code: string; elementId?: string }[];
          }>(await admin("POST", "/model-validations", model));
          assert.equal(report.deployable, false);
          return report.diagnostics;
        };
        assert.ok(
          (
            await diagnostics(
              xml.replace(
                'getriebe:connection="inventory"',
                'getriebe:connection="missing"',
              ),
            )
          ).some(
            ({ code, elementId }) =>
              code === "unknown-connector-connection" &&
              elementId === "readStock",
          ),
        );
        for (const target of [
          "https://external.invalid",
          "//external.invalid",
          "stock/../admin",
          "%2e%2e/admin",
          "stock?key=value",
        ]) {
          assert.ok(
            (
              await diagnostics(
                xml.replace(/&quot;stock&quot;|&#34;stock&#34;/u, (value) =>
                  value.replace("stock", target),
                ),
              )
            ).some(
              ({ code, elementId }) =>
                code === "invalid-connector-setting" &&
                elementId === "readStock",
            ),
            target,
          );
        }
        const connectorOperation = xml.replace(
          '<bpmn:serviceTask id="readStock"',
          '<bpmn:serviceTask id="readStock" operationRef="StockOperation"',
        );
        assert.ok(
          (await diagnostics(connectorOperation)).some(
            ({ code, elementId }) =>
              code === "unsupported-connector-operation" &&
              elementId === "readStock",
          ),
        );
        const malformedMapping = xml.replace(
          /(<bpmn:dataInputAssociation(?: [^>]*)?>\s*<bpmn:sourceRef>)productCode(<\/bpmn:sourceRef>)/u,
          "$1quantity$2",
        );
        assert.notEqual(malformedMapping, xml);
        assert.ok(
          (await diagnostics(malformedMapping)).some(
            ({ elementId }) => elementId === "readStock",
          ),
        );
      }

      for (const [sku, elementId, state, code] of [
        ["drop-read", "readStock", "failed", "service-connector-transport"],
        ["reject-write", "reserveStock", "failed", "service-connector-http"],
        ["redirect-write", "reserveStock", "unknown", "service-connector-http"],
        [
          "drop-write",
          "reserveStock",
          "unknown",
          "service-connector-transport",
        ],
        [
          "invalid-result",
          "reserveStock",
          "unknown",
          "service-connector-response",
        ],
        [
          "echo-secret",
          "reserveStock",
          "unknown",
          "service-connector-response",
        ],
      ] as const) {
        const get = await start({ productCode: sku, quantity: "2" });
        const failed = await vi.waitFor(async () => {
          const instance = await get();
          const execution = instance.serviceTasks.find(
            (task) => task.bpmnElementId === elementId,
          );
          assert.ok(execution);
          const [attempt] = execution.attempts;
          assert.ok(attempt);
          assert.equal(attempt.state, state);
          assert.equal(execution.attempts.length, 1);
          assert.equal(instance.status, "active");
          assert.equal(instance.data.reservationId, undefined);
          assert.ok(!JSON.stringify(instance).includes(secret));
          return `/service-tasks/${execution.id}/attempts/${attempt.id}`;
        });
        const attempt = await json<{
          diagnostics: readonly { code: string; message: string }[];
          result?: object;
        }>(await admin("GET", failed));
        assert.equal(attempt.result, undefined);
        assert.equal(attempt.diagnostics.at(-1)?.code, code);
        assert.ok(!JSON.stringify(attempt).includes(secret));
        if (state === "unknown")
          assert.match(
            attempt.diagnostics.at(-1)?.message ?? "",
            /external action may have occurred/u,
          );
      }
      assert.deepEqual(
        inventory.calls
          .filter(({ method }) => method === "POST")
          .map(({ sku }) => sku),
        [
          "W123",
          "reject-write",
          "redirect-write",
          "drop-write",
          "invalid-result",
          "echo-secret",
        ],
      );
      assert.ok(!cli.output().includes(secret));
    });
  }
});

test("a second registered connector and a registered handler run through the same service boundary", async (t) => {
  const received: string[] = [];
  const connector: ServiceConnector = {
    description: {
      id: "test-receipt",
      version: "1",
      label: "Test receipt",
      settings: [{ id: "prefix", label: "Prefix", choices: ["demo"] }],
      inputs: ["decimal"],
      outputs: ["string"],
    },
    connections: ["local"],
    invoke: ({ binding, inputs, context }) =>
      Effect.sync(() => {
        received.push(context.attemptId);
        const amount = inputs.amount;
        assert.ok(amount?.kind === "decimal");
        return {
          receipt: {
            kind: "string",
            value: `${binding.configuration.prefix}-${amount.value}`,
          },
        };
      }),
  };
  const scope = Effect.runSync(Scope.make("sequential"));
  t.onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const server = await Effect.runPromise(
    Scope.provide(
      makeServer({
        storage: { kind: "sqlite", path: ":memory:" },
        examples: true,
        serviceConnectors: [connector],
      }),
      scope,
    ),
  );
  const admin = await signIn(
    await Effect.runPromise(server.listen({ host: "127.0.0.1", port: 0 })),
    "admin",
  );
  const xml = serviceTaskModel().replace(
    'getriebe:handler="receipt"',
    'getriebe:connector="test-receipt" getriebe:connectorVersion="1" getriebe:connection="local" getriebe:connectorConfig="{&quot;prefix&quot;:&quot;demo&quot;}"',
  );
  const start = await provision(admin, xml);
  const details = await start({ amount: "12.5" });
  await vi.waitFor(async () => {
    const instance = await details();
    assert.equal(instance.status, "completed");
    assert.equal(instance.data.receipt, "demo-12.5");
    assert.deepEqual(received, [instance.serviceTasks[0]?.attempts[0]?.id]);
  });

  const registered = serviceTaskModel()
    .replace("urn:service-example", "urn:handler-example")
    .replace('getriebe:handler="receipt"', 'getriebe:handler="check-amount"')
    .replace('structureRef="xsd:string"', 'structureRef="xsd:boolean"')
    .replace('name="receipt"', 'name="eligible"');
  const startHandler = await provision(admin, registered);
  const handlerDetails = await startHandler({ amount: "100" });
  await vi.waitFor(async () => {
    const instance = await handlerDetails();
    assert.equal(instance.status, "completed");
    assert.equal(instance.data.receipt, true);
  });
});
