import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { findBpmnNode, importBpmn } from "@getriebe/bpmn";
import { test } from "vitest";
import {
  type HttpClient,
  json,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { defineServiceHandler, fault } from "../src/index.ts";
import type { ModeledErrorEvent } from "../src/instances/repository.ts";
import { listen } from "./fixture.ts";

const fixture = (name: string) =>
  readFileSync(
    new URL(`../../../packages/bpmn/fixtures/${name}`, import.meta.url),
    "utf8",
  );
const bpmn = fixture("service-operation.bpmn");
const schemaFiles = { "reservation.xsd": fixture("reservation.xsd") };
const closed = "DELIVERY_WINDOW_CLOSED";

const ports = {
  inputs: { slotId: "string", warehouseId: "string" },
  outputs: { reservationId: "string" },
} as const;

test("imports local operations and resolves structured XSD bindings to named ports", () => {
  const result = importBpmn(bpmn, { schemaFiles });
  assert.equal(result.status, "valid", JSON.stringify(result));
  const reserve = findBpmnNode(result.model, "Reserve");
  assert.equal(reserve?.kind, "serviceTask");
  assert.equal(reserve.operation?.interfaceId, "Warehouse");
  assert.equal(reserve.operation?.id, "ReserveSlot");
  assert.deepEqual(reserve.operation?.errorCodes, [closed]);
  assert.deepEqual(reserve.inputs, [
    { name: "slotId", source: "requestedSlot", kind: "string" },
    { name: "warehouseId", source: "warehouse", kind: "string" },
  ]);
  assert.deepEqual(reserve.outputs, [
    { name: "reservationId", target: "confirmedReservation", kind: "string" },
  ]);

  const withoutOutput = bpmn
    .replace(/ *<bpmn:outMessageRef>.*<\/bpmn:outMessageRef>\n/u, "")
    .replace(/ *<bpmn:dataOutput id="Response".*\/>\n/u, "")
    .replace(/<bpmn:outputSet>.*<\/bpmn:outputSet>/u, "<bpmn:outputSet />")
    .replace(
      / *<bpmn:dataOutputAssociation>[\s\S]+?<\/bpmn:dataOutputAssociation>\n/u,
      "",
    );
  const oneWay = importBpmn(withoutOutput, { schemaFiles });
  assert.equal(oneWay.status, "valid", JSON.stringify(oneWay));
  const oneWayTask = findBpmnNode(oneWay.model, "Reserve");
  assert.equal(oneWayTask?.kind, "serviceTask");
  assert.equal(oneWayTask.operation?.output, undefined);
  assert.deepEqual(oneWayTask.outputs, []);
});

test("diagnoses invalid operation references, ports, assignments and boundary handlers", () => {
  const duplicate = bpmn.match(
    / {4}<bpmn:boundaryEvent[\s\S]+?<\/bpmn:boundaryEvent>/u,
  )?.[0];
  assert.ok(duplicate);
  for (const [model, code, elementId] of [
    [
      bpmn.replace(
        'operationRef="tns:ReserveSlot"',
        'operationRef="tns:Warehouse"',
      ),
      "invalid-operation-reference",
      "Reserve",
    ],
    [
      bpmn.replace(
        "tns:ReservationRequest.V1</bpmn:inMessageRef>",
        "tns:Missing</bpmn:inMessageRef>",
      ),
      "invalid-operation-message",
      "ReserveSlot",
    ],
    [
      bpmn.replace(
        "tns:WindowClosed</bpmn:errorRef>",
        "tns:Missing</bpmn:errorRef>",
      ),
      "invalid-error-reference",
      undefined,
    ],
    [
      bpmn.replace(
        'id="Response" itemSubjectRef="tns:ResponsePayload"',
        'id="Response" itemSubjectRef="tns:RequestPayload"',
      ),
      "invalid-operation-io",
      "Reserve",
    ],
    [
      bpmn.replaceAll('structureRef="xs:string"', 'structureRef="xs:boolean"'),
      "invalid-message-binding",
      undefined,
    ],
    [
      bpmn.replace(/ *<bpmn:errorRef>.*<\/bpmn:errorRef>\n/u, ""),
      "undeclared-service-error",
      "CatchWindowClosed",
    ],
    [
      bpmn.replace(
        duplicate,
        `${duplicate}\n${duplicate.replace("CatchWindowClosed", "DuplicateCatch")}`,
      ),
      "duplicate-error-handler",
      "DuplicateCatch",
    ],
  ] as const) {
    const result = importBpmn(model, { schemaFiles });
    assert.equal(result.status, "invalid", JSON.stringify(result));
    assert.ok(
      result.diagnostics.some(
        (issue) =>
          issue.code === code &&
          (elementId === undefined || issue.elementId === elementId),
      ),
      JSON.stringify(result),
    );
  }
});

interface Deployment {
  readonly modelId: string;
  readonly versionId: string;
}
interface Instance {
  readonly status: string;
  readonly data: Readonly<Record<string, string>>;
  readonly issues: readonly {
    readonly type: string;
    readonly bpmnElementId: string;
  }[];
  readonly userTasks: readonly {
    readonly bpmnElementId: string;
    readonly state: string;
  }[];
  readonly serviceTasks: readonly {
    readonly id: string;
    readonly state: string;
    readonly attempts: readonly {
      readonly id: string;
      readonly state: string;
      readonly faultCode?: string;
    }[];
  }[];
  readonly modeledErrors?: readonly ModeledErrorEvent[];
}

async function start(
  admin: HttpClient,
  deployment: Deployment,
  data: Record<string, string>,
) {
  return json<{ id: string }>(
    await admin("POST", `/models/${deployment.modelId}/instances`, {
      versionId: deployment.versionId,
      data,
    }),
    201,
  );
}

async function settled(admin: HttpClient, id: string, expected: string) {
  const deadline = Date.now() + 5_000;
  let instance: Instance;
  do {
    instance = await json<Instance>(await admin("GET", `/instances/${id}`));
    if (instance.serviceTasks[0]?.state === expected) return instance;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`Expected ${expected}, received ${JSON.stringify(instance)}`);
}

durableStorageSuite("Effect Service Task operation", (storage) => {
  test("writes the successful output and follows only the exact boundary on an accepted fault", async (t) => {
    const handler = defineServiceHandler(ports, ({ slotId, warehouseId }) => {
      assert.equal(warehouseId.value, "warehouse-1");
      if (slotId.value === "closed") return fault(closed);
      if (slotId.value === "unknown") return fault(closed.toLowerCase());
      return {
        reservationId: { kind: "string", value: `reservation/${slotId.value}` },
      };
    });
    const { origin } = await listen(t, {
      storage: await storage(t),
      serviceHandlers: new Map([["reserve-slot", handler]]),
    });
    const admin = await signIn(origin, "admin");
    const deployed = await json<Deployment>(
      await admin("POST", "/deployments", { bpmn, schemaFiles }),
      201,
    );

    const normal = await start(admin, deployed, {
      requestedSlot: "available",
      warehouse: "warehouse-1",
    });
    const success = await settled(admin, normal.id, "completed");
    assert.equal(success.status, "completed");
    assert.equal(success.data.confirmedReservation, "reservation/available");
    assert.deepEqual(success.userTasks, []);
    assert.equal(success.modeledErrors, undefined);

    const rejected = await start(admin, deployed, {
      requestedSlot: "closed",
      warehouse: "warehouse-1",
      confirmedReservation: "earlier",
    });
    const handled = await settled(admin, rejected.id, "faulted");
    assert.equal(handled.status, "active");
    assert.equal(handled.data.confirmedReservation, "earlier");
    assert.deepEqual(handled.issues, []);
    assert.deepEqual(
      handled.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      ["ChooseAnotherSlot"],
    );
    const [execution] = handled.serviceTasks;
    const [attempt] = execution?.attempts ?? [];
    assert.ok(execution && attempt);
    assert.equal(attempt.faultCode, closed);
    assert.equal(handled.modeledErrors?.length, 1);
    const event = handled.modeledErrors?.[0];
    assert.equal(event?.errorCode, closed);
    assert.equal(event?.source.serviceExecutionId, execution.id);
    assert.equal(event?.source.serviceAttemptId, attempt.id);
    assert.equal(event?.handler?.bpmnElementId, "CatchWindowClosed");

    const invalid = await start(admin, deployed, {
      requestedSlot: "unknown",
      warehouse: "warehouse-1",
    });
    const failure = await settled(admin, invalid.id, "failed");
    assert.equal(failure.status, "active");
    assert.equal(failure.data.confirmedReservation, undefined);
    assert.deepEqual(failure.userTasks, []);
    assert.equal(failure.modeledErrors, undefined);
    assert.equal(failure.issues.length, 1);
    assert.equal(failure.issues[0]?.bpmnElementId, "Reserve");
    assert.match(failure.issues[0]?.type ?? "", /undeclared-service-fault$/u);
  });

  test("rejects incompatible handler contracts at preflight and leaves a legacy activation open on fault", async (t) => {
    const legacy = `<?xml version="1.0"?>
      <bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
        xmlns:getriebe="https://tokenjanitor.github.io/getriebe/bpmn/extensions/v1" targetNamespace="urn:example:legacy">
        <bpmn:process id="Legacy" isExecutable="true">
          <bpmn:startEvent id="Start" />
          <bpmn:serviceTask id="LegacyService" getriebe:handler="legacy" />
          <bpmn:endEvent id="End" />
          <bpmn:sequenceFlow id="Begin" sourceRef="Start" targetRef="LegacyService" />
          <bpmn:sequenceFlow id="Finish" sourceRef="LegacyService" targetRef="End" />
        </bpmn:process>
      </bpmn:definitions>`;
    const legacyHandler = defineServiceHandler(
      { inputs: {}, outputs: {} },
      () => fault(closed),
    );
    const mismatched = defineServiceHandler(ports, () => fault(closed));
    const staticMismatch = defineServiceHandler(
      { ...ports, faultCodes: ["SLOT_MISSING"] },
      () => fault("SLOT_MISSING"),
    );
    const { origin } = await listen(t, {
      storage: await storage(t),
      serviceHandlers: new Map([
        ["legacy", legacyHandler],
        ["reserve-slot", mismatched],
        ["static-mismatch", staticMismatch],
      ]),
    });
    const admin = await signIn(origin, "admin");
    for (const [model, code] of [
      [
        bpmn
          .replace("warehouseId</bpmn:to>", "wrong</bpmn:to>")
          .replace(
            'getriebe:handler="reserve-slot"',
            'getriebe:handler="legacy"',
          ),
        "invalid-message-binding",
      ],
      [
        bpmn.replace(
          'getriebe:handler="reserve-slot"',
          'getriebe:handler="legacy"',
        ),
        "service-handler-contract-mismatch",
      ],
      [
        bpmn.replace(
          'getriebe:handler="reserve-slot"',
          'getriebe:handler="static-mismatch"',
        ),
        "service-handler-fault-mismatch",
      ],
    ] as const) {
      const result = await json<{
        deployable: boolean;
        diagnostics: { code: string }[];
      }>(
        await admin("POST", "/model-validations", { bpmn: model, schemaFiles }),
      );
      assert.equal(result.deployable, false);
      assert.ok(
        result.diagnostics.some((issue) => issue.code === code),
        JSON.stringify(result),
      );
    }

    const deployed = await json<Deployment>(
      await admin("POST", "/deployments", legacy),
      201,
    );
    const instance = await start(admin, deployed, {});
    const failure = await settled(admin, instance.id, "failed");
    assert.equal(failure.status, "active");
    assert.equal(failure.issues.length, 1);
    assert.match(failure.issues[0]?.type ?? "", /undeclared-service-fault$/u);
    assert.equal(failure.modeledErrors, undefined);
  });
});
