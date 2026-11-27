import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { BPMN_NAMESPACE, EXTENSION_NAMESPACE } from "@getriebe/bpmn";
import { expect, test } from "vitest";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { serviceDispatchSuite } from "../../server-test/support/service-dispatch.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { createServer, defineServiceHandler } from "../src/index.ts";
import { listen } from "./server-fixture.ts";

const start = '<bpmn:startEvent id="start"/>';
const end = '<bpmn:endEvent id="end"/>';
const task = `<bpmn:serviceTask id="service" getriebe:handler="receipt">
  <bpmn:ioSpecification>
    <bpmn:dataInput id="input" name="amount" itemSubjectRef="Decimal"/>
    <bpmn:dataOutput id="output" name="receipt" itemSubjectRef="Text"/>
    <bpmn:inputSet><bpmn:dataInputRefs>input</bpmn:dataInputRefs></bpmn:inputSet>
    <bpmn:outputSet><bpmn:dataOutputRefs>output</bpmn:dataOutputRefs></bpmn:outputSet>
  </bpmn:ioSpecification>
  <bpmn:dataInputAssociation><bpmn:sourceRef>amount</bpmn:sourceRef><bpmn:targetRef>input</bpmn:targetRef></bpmn:dataInputAssociation>
  <bpmn:dataOutputAssociation><bpmn:sourceRef>output</bpmn:sourceRef><bpmn:targetRef>receipt</bpmn:targetRef></bpmn:dataOutputAssociation>
</bpmn:serviceTask>`;
function flow(id: string, source: string, target: string): string {
  return `<bpmn:sequenceFlow id="${id}" sourceRef="${source}" targetRef="${target}"/>`;
}

function model(): string {
  const body =
    flow("toService", "start", "service") + flow("toEnd", "service", "end");
  return `<bpmn:definitions xmlns:bpmn="${BPMN_NAMESPACE}" xmlns:getriebe="${EXTENSION_NAMESPACE}"
        xmlns:xsd="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:service-example">
      <bpmn:itemDefinition id="Decimal" structureRef="xsd:decimal"/>
      <bpmn:itemDefinition id="Text" structureRef="xsd:string"/>
      <bpmn:resource id="reviewer"/>
      <bpmn:process id="orders" isExecutable="true">
        <bpmn:dataObject id="amount" itemSubjectRef="Decimal"/>
        <bpmn:dataObject id="receipt" itemSubjectRef="Text"/>
        ${start}${end}${task}${body}
      </bpmn:process>
    </bpmn:definitions>`;
}

const ports = {
  inputs: { amount: "decimal" },
  outputs: { receipt: "string" },
} as const;

interface Execution {
  readonly id: string;
  readonly state: string;
  readonly attempts: readonly { id: string; state: string }[];
}

async function current(
  client: HttpClient,
  instanceId: string,
): Promise<Execution | undefined> {
  const instance = await json<{ serviceTasks: Execution[] }>(
    await client("GET", `/instances/${instanceId}`),
  );
  return instance.serviceTasks[0];
}

durableStorageSuite("Nest service dispatch", (storage) => {
  test("shutdown reports an interrupted service as unknown and waits for an explicit administrator retry", async (t) => {
    const gate = Promise.withResolvers<void>();
    const invoked = Promise.withResolvers<void>();
    let calls = 0;
    const handler = defineServiceHandler(ports, async ({ amount }) => {
      calls++;
      if (calls === 1) {
        invoked.resolve();
        await gate.promise;
      }
      return { receipt: { kind: "string", value: amount.value } };
    });
    const options = {
      storage: await storage(t),
      serviceHandlers: new Map([["receipt", handler]]),
    };
    const first = await listen(t, options);
    t.onTestFinished(() => gate.resolve());
    const requester = await signIn(first.origin, "requester");
    const admin = await signIn(first.origin, "admin");
    const deployment = await json<{ modelId: string }>(
      await admin("POST", "/deployments", model()),
      201,
    );
    const instance = await json<{ id: string }>(
      await requester("POST", `/models/${deployment.modelId}/instances`, {
        data: { amount: "1" },
      }),
      201,
    );
    await Promise.race([
      invoked.promise,
      delay(2_000).then(() => {
        throw new Error("Handler did not start");
      }),
    ]);
    const pending = await current(requester, instance.id);
    assert.ok(pending);
    assert.equal(pending.state, "running");

    await first.app.close();
    const restarted = await listen(t, options);
    const actor = await signIn(restarted.origin, "requester");
    const operator = await signIn(restarted.origin, "admin");
    const restored = await current(actor, instance.id);
    assert.equal(restored?.state, "unknown");
    assert.equal(restored?.id, pending.id);
    const path = `/service-tasks/${pending.id}/attempts`;
    await problem(await actor("POST", path), 403, "forbidden");
    assert.equal(calls, 1);
    gate.resolve();
    assert.equal((await operator("POST", path)).status, 201);
    await expect
      .poll(async () => (await current(actor, instance.id))?.state)
      .toBe("completed");
    assert.equal(calls, 2);
    const outcome = await current(actor, instance.id);
    assert.deepEqual(
      outcome?.attempts.map(({ state }) => state),
      ["unknown", "completed"],
    );
  });
});

serviceDispatchSuite("NestJS", async (options) => {
  const app = await createServer(options);
  await app.listen(0, "127.0.0.1");
  return { origin: await app.getUrl(), close: () => app.close() };
});
