import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "vitest";
import { json, signIn } from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import {
  bpmn,
  closed,
  type Deployment,
  schemaFiles,
  settled,
  start,
} from "../test-support/service-operation.ts";
import { listen } from "./fixture.ts";

const rule = {
  status: 409,
  field: "code",
  equals: "slot_closed",
  errorCode: closed,
};
const attribute = (value: unknown) =>
  JSON.stringify(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
const model = (rules: unknown = [rule]) =>
  bpmn.replace(
    'getriebe:handler="reserve-slot"',
    `getriebe:connector="http-rest"
      getriebe:connectorVersion="1" getriebe:connection="warehouse"
      getriebe:connectorConfig="${attribute({ method: "POST", path: "reserve" })}"
      getriebe:connectorFaultRules="${attribute(rules)}"`,
  );

durableStorageSuite("HTTP modeled faults", (storage) => {
  test("preflights rules and settles only the confirmed, declared HTTP fault", async (t) => {
    const calls: string[] = [];
    const warehouse = createServer(async (request, response) => {
      assert.equal(request.url, "/reserve");
      assert.equal(request.method, "POST");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.ok(
        input &&
          typeof input === "object" &&
          "warehouseId" in input &&
          "slotId" in input,
      );
      assert.equal(input.warehouseId, "warehouse-1");
      const slot = input.slotId;
      assert.ok(typeof slot === "string");
      calls.push(slot);
      if (slot === "drop") {
        request.socket.destroy();
        return;
      }
      if (slot === "available") {
        response
          .writeHead(201)
          .end(JSON.stringify({ reservationId: "reservation/available" }));
        return;
      }
      if (slot === "malformed") {
        response.writeHead(409).end('{"code":"slot_closed"');
        return;
      }
      const statuses = slot === "wrong-status" ? 422 : 409;
      const body =
        slot === "missing"
          ? { debug: "do not persist me" }
          : {
              code: slot === "wrong-value" ? "SLOT_CLOSED" : "slot_closed",
              debug: "do not persist me",
            };
      response.writeHead(statuses).end(JSON.stringify(body));
    });
    t.onTestFinished(
      () =>
        new Promise<void>((resolve, reject) =>
          warehouse.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    await new Promise<void>((resolve, reject) => {
      warehouse.once("error", reject);
      warehouse.listen(0, "127.0.0.1", resolve);
    });
    const address = warehouse.address();
    assert.ok(address && typeof address !== "string");
    const httpConnections = [
      { name: "warehouse", baseUrl: `http://127.0.0.1:${address.port}/` },
    ];
    const { origin } = await listen(t, {
      storage: await storage(t),
      httpConnections,
    });
    const admin = await signIn(origin, "admin");

    for (const [invalidRules, expected] of [
      [[{ ...rule, status: 201 }], "invalid-http-fault-rule"],
      [[{ ...rule, errorCode: "UNKNOWN" }], "undeclared-http-fault"],
      [[rule, { ...rule, field: "another" }], "ambiguous-http-fault-rule"],
      [[rule, rule], "ambiguous-http-fault-rule"],
    ] as const) {
      const report = await json<{
        deployable: boolean;
        diagnostics: readonly { code: string; elementId?: string }[];
      }>(
        await admin("POST", "/model-validations", {
          bpmn: model(invalidRules),
          schemaFiles,
        }),
      );
      assert.equal(report.deployable, false);
      assert.ok(
        report.diagnostics.some(
          ({ code, elementId }) => code === expected && elementId === "Reserve",
        ),
        JSON.stringify(report),
      );
    }
    const disjoint = await json<{ deployable: boolean }>(
      await admin("POST", "/model-validations", {
        bpmn: model([
          rule,
          { ...rule, equals: "also_closed" },
          { ...rule, field: "reason", status: 410 },
        ]),
        schemaFiles,
      }),
    );
    assert.equal(disjoint.deployable, true);

    const exported = process.env.GETRIEBE_TEST_HTTP_FAULT_BPMN;
    const definition = exported ? readFileSync(exported, "utf8") : model();
    const deployed = await json<Deployment>(
      await admin("POST", "/deployments", { bpmn: definition, schemaFiles }),
      201,
    );
    for (const [slot, serviceState] of [
      ["available", "completed"],
      ["closed", "faulted"],
      ["wrong-value", "failed"],
      ["missing", "failed"],
      ["wrong-status", "failed"],
      ["malformed", "failed"],
      ["drop", "unknown"],
    ] as const) {
      const { id } = await start(admin, deployed, {
        requestedSlot: slot,
        warehouse: "warehouse-1",
      });
      const result = await settled(admin, id, serviceState);
      assert.equal(
        result.data.confirmedReservation,
        slot === "available" ? "reservation/available" : undefined,
      );
      assert.equal(
        result.modeledErrors?.[0]?.errorCode,
        slot === "closed" ? closed : undefined,
      );
      if (slot === "closed") {
        assert.equal(result.userTasks.length, 1);
        assert.ok(result.modeledErrors?.[0]?.handler);
      } else assert.deepEqual(result.userTasks, []);
      assert.equal(
        result.issues.length,
        ["failed", "unknown"].includes(serviceState) ? 1 : 0,
      );
      assert.equal(JSON.stringify(result).includes("do not persist me"), false);
    }
    assert.deepEqual(calls, [
      "available",
      "closed",
      "wrong-value",
      "missing",
      "wrong-status",
      "malformed",
      "drop",
    ]);
  });
});
