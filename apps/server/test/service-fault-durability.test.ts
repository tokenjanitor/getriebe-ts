import assert from "node:assert/strict";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { test, vi } from "vitest";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import {
  defineEffectServiceHandler,
  defineServiceHandler,
  fault,
} from "../src/index.ts";
import { applyResult } from "../src/instances/data.ts";
import { loadModelExecution } from "../src/instances/execution.ts";
import {
  getProcessInstance,
  type ModeledErrorEvent,
  saveProcessInstance,
} from "../src/instances/repository.ts";
import { processTimer } from "../src/instances/timer-worker.ts";
import { getModelVersion } from "../src/models/versions.ts";
import {
  bpmn,
  closed,
  type Deployment,
  type Instance,
  ports,
  schemaFiles,
  settled,
  start,
} from "../test-support/service-operation.ts";
import { createServer, listen, openStorage } from "./fixture.ts";

const request = { requestedSlot: "a", warehouse: "warehouse-1" };

function callee(direct: boolean) {
  const model = bpmn.replace(
    / {4}<bpmn:property id="requestedSlot".*\n {4}<bpmn:property id="warehouse".*\n {4}<bpmn:property id="confirmedReservation".*\n/u,
    `    <bpmn:ioSpecification>
      <bpmn:dataInput id="requestedSlot" name="requestedSlot" itemSubjectRef="tns:Text" />
      <bpmn:dataInput id="warehouse" name="warehouse" itemSubjectRef="tns:Text" />
      <bpmn:dataOutput id="confirmedReservation" name="confirmedReservation" itemSubjectRef="tns:Text" />
      <bpmn:inputSet><bpmn:dataInputRefs>requestedSlot</bpmn:dataInputRefs><bpmn:dataInputRefs>warehouse</bpmn:dataInputRefs></bpmn:inputSet>
      <bpmn:outputSet><bpmn:dataOutputRefs>confirmedReservation</bpmn:dataOutputRefs></bpmn:outputSet>
    </bpmn:ioSpecification>\n`,
  );
  return direct
    ? model
    : model
        .replace(/ {4}<bpmn:boundaryEvent[\s\S]+?<\/bpmn:boundaryEvent>\n/u, "")
        .replace(/ {4}<bpmn:userTask[\s\S]+?<\/bpmn:userTask>\n/u, "")
        .replace(/^.*id="(Replanned|PickSlot|SlotChanged)".*\n/gmu, "");
}

function caller(outerCode: string, timer = false) {
  return `<?xml version="1.0"?>
  <bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
    xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:leaf="urn:example:reservation"
    expressionLanguage="https://tokenjanitor.github.io/getriebe/languages/expression/v1"
    targetNamespace="urn:example:reservation:caller">
    <bpmn:import namespace="urn:example:reservation" location="service-operation.bpmn"
      importType="http://www.omg.org/spec/BPMN/20100524/MODEL" />
    <bpmn:itemDefinition id="Text" structureRef="xs:string" />
    <bpmn:resource id="requester" />
    <bpmn:error id="OuterError" errorCode="${outerCode}" />
    <bpmn:process id="ReserveOrder" isExecutable="true">
      <bpmn:property id="requestedSlot" itemSubjectRef="Text" />
      <bpmn:property id="warehouse" itemSubjectRef="Text" />
      <bpmn:property id="confirmedReservation" itemSubjectRef="Text" />
      <bpmn:startEvent id="Start" />
      <bpmn:callActivity id="CallWarehouse" calledElement="leaf:Reservation">
        <bpmn:ioSpecification>
          <bpmn:dataInput id="Slot" name="requestedSlot" itemSubjectRef="Text" />
          <bpmn:dataInput id="Warehouse" name="warehouse" itemSubjectRef="Text" />
          <bpmn:dataOutput id="Reservation" name="confirmedReservation" itemSubjectRef="Text" />
          <bpmn:inputSet><bpmn:dataInputRefs>Slot</bpmn:dataInputRefs><bpmn:dataInputRefs>Warehouse</bpmn:dataInputRefs></bpmn:inputSet>
          <bpmn:outputSet><bpmn:dataOutputRefs>Reservation</bpmn:dataOutputRefs></bpmn:outputSet>
        </bpmn:ioSpecification>
        <bpmn:dataInputAssociation><bpmn:sourceRef>requestedSlot</bpmn:sourceRef><bpmn:targetRef>Slot</bpmn:targetRef></bpmn:dataInputAssociation>
        <bpmn:dataInputAssociation><bpmn:sourceRef>warehouse</bpmn:sourceRef><bpmn:targetRef>Warehouse</bpmn:targetRef></bpmn:dataInputAssociation>
        <bpmn:dataOutputAssociation><bpmn:sourceRef>Reservation</bpmn:sourceRef><bpmn:targetRef>confirmedReservation</bpmn:targetRef></bpmn:dataOutputAssociation>
      </bpmn:callActivity>
      <bpmn:boundaryEvent id="CatchOuter" attachedToRef="CallWarehouse">
        <bpmn:errorEventDefinition errorRef="OuterError" />
      </bpmn:boundaryEvent>
      <bpmn:userTask id="ChooseInCaller">
        <bpmn:potentialOwner><bpmn:resourceRef>requester</bpmn:resourceRef></bpmn:potentialOwner>
      </bpmn:userTask>
      <bpmn:endEvent id="Reserved" />
      <bpmn:endEvent id="Replanned" />
      <bpmn:sequenceFlow id="Begin" sourceRef="Start" targetRef="CallWarehouse" />
      <bpmn:sequenceFlow id="Success" sourceRef="CallWarehouse" targetRef="Reserved" />
      <bpmn:sequenceFlow id="Recover" sourceRef="CatchOuter" targetRef="ChooseInCaller" />
      <bpmn:sequenceFlow id="Recovered" sourceRef="ChooseInCaller" targetRef="Replanned" />
      ${
        timer
          ? `<bpmn:boundaryEvent id="StopWaiting" attachedToRef="CallWarehouse">
        <bpmn:timerEventDefinition><bpmn:timeDuration>"P1D"</bpmn:timeDuration></bpmn:timerEventDefinition>
      </bpmn:boundaryEvent>
      <bpmn:endEvent id="Cancelled" />
      <bpmn:sequenceFlow id="Stop" sourceRef="StopWaiting" targetRef="Cancelled" />`
          : ""
      }
    </bpmn:process>
  </bpmn:definitions>`;
}

function gatedHandler() {
  const calls: { readonly instanceId: string; readonly reply: () => void }[] =
    [];
  const handler = defineEffectServiceHandler(ports, (_, { instanceId }) =>
    Effect.promise(async () => {
      const gate = Promise.withResolvers<void>();
      calls.push({ instanceId, reply: () => gate.resolve() });
      await gate.promise;
      return fault(closed);
    }),
  );
  return { calls, serviceHandlers: new Map([["reserve-slot", handler]]) };
}

durableStorageSuite("Service Fault durability", (storage) => {
  test("selects a direct or outer boundary and exposes unhandled faults once to Backoffice", async (t) => {
    const handler = defineServiceHandler(ports, () => fault(closed));
    const { origin } = await listen(t, {
      storage: await storage(t),
      serviceHandlers: new Map([["reserve-slot", handler]]),
    });
    const admin = await signIn(origin, "admin");
    const requester = await signIn(origin, "requester");
    for (const [direct, outerCode, handlerId, nextTask] of [
      [true, closed, "CatchWindowClosed", "ChooseAnotherSlot"],
      [false, closed, "CatchOuter", "ChooseInCaller"],
      [false, "SLOT_MISSING", undefined, undefined],
    ] as const) {
      const leaf = await json<Deployment>(
        await admin("POST", "/deployments", {
          bpmn: callee(direct),
          schemaFiles,
        }),
        201,
      );
      const root = await json<Deployment>(
        await admin("POST", "/deployments", caller(outerCode)),
        201,
      );
      const { id } = await start(admin, root, request);
      const result = await settled(admin, id, "faulted");
      assert.equal(
        result.status,
        handlerId === undefined ? "failed" : "active",
      );
      assert.deepEqual(result.data, request);
      assert.deepEqual(
        result.userTasks.map(({ bpmnElementId }) => bpmnElementId),
        nextTask === undefined ? [] : [nextTask],
      );
      assert.equal(result.modeledErrors?.length, 1);
      const event = result.modeledErrors?.[0];
      const [execution] = result.serviceTasks;
      assert.ok(event && execution?.attempts[0]);
      assert.equal(event.source.bpmnElementId, "Reserve");
      assert.equal(event.source.versionId, leaf.versionId);
      assert.equal(event.source.serviceExecutionId, execution.id);
      assert.equal(event.source.serviceAttemptId, execution.attempts[0].id);
      assert.equal(event.errorCode, closed);
      assert.equal(event.handler?.bpmnElementId, handlerId);
      assert.equal(event.scopePath?.[0]?.bpmnElementId, "CallWarehouse");
      assert.equal(
        event.handler?.versionId,
        direct ? leaf.versionId : handlerId ? root.versionId : undefined,
      );
      const inspection = `/admin/instances/${id}/execution`;
      const history = await json<{ modeledErrors: ModeledErrorEvent[] }>(
        await admin("GET", inspection),
      );
      assert.deepEqual(history.modeledErrors, result.modeledErrors);
      await problem(await requester("GET", inspection), 403, "forbidden");
      if (handlerId === undefined) {
        assert.equal(result.issues.length, 1);
        assert.equal(result.issues[0]?.bpmnElementId, "Reserve");
        assert.match(result.issues[0]?.type ?? "", /unhandled-bpmn-error$/u);
        const items = await json<{
          items: { instanceId: string; modeledError?: ModeledErrorEvent }[];
        }>(await admin("GET", "/admin/problems"));
        assert.deepEqual(
          items.items
            .filter(({ instanceId }) => instanceId === id)
            .map(({ modeledError }) => modeledError),
          [event],
        );
      } else assert.deepEqual(result.issues, []);
    }
  });

  test("a scope timeout and an escaping fault have one effective outcome in either order", async (t) => {
    const durable = await openStorage(await storage(t));
    t.onTestFinished(durable.close);
    const { calls, serviceHandlers } = gatedHandler();
    const app = await createServer({
      transactions: durable.transactions,
      serviceHandlers,
    });
    t.onTestFinished(async () => {
      for (const entry of calls) entry.reply();
      await app.close();
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const admin = await signIn(origin, "admin");
    await json(
      await admin("POST", "/deployments", { bpmn: callee(false), schemaFiles }),
      201,
    );
    const root = await json<Deployment>(
      await admin("POST", "/deployments", caller(closed, true)),
      201,
    );
    const expect = new Map<string, Instance>();
    for (const timerFirst of [true, false]) {
      const { id } = await start(admin, root, request);
      const reply = await vi.waitFor(() => {
        const call = calls.find(({ instanceId }) => instanceId === id);
        assert.ok(call);
        return call.reply;
      });
      const candidates = await Effect.runPromise(
        durable.transactions.run((tx) => {
          assert.ok(tx.timers);
          return tx.timers.list(Number.MAX_SAFE_INTEGER, 100);
        }),
      );
      const timer = candidates.find(({ instanceId }) => instanceId === id);
      assert.ok(timer && timer.kind === "workflow");
      const timeout = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(timer.dueAt);
            return yield* durable.transactions.run((tx) =>
              processTimer(tx, timer),
            );
          }).pipe(Effect.provide(TestClock.layer())),
        );
      if (timerFirst) await timeout();
      reply();
      const result = await settled(
        admin,
        id,
        timerFirst ? "withdrawn" : "faulted",
      );
      if (!timerFirst) assert.equal(await timeout(), "ignored");
      assert.equal(result.status, timerFirst ? "completed" : "active");
      assert.equal(result.modeledErrors?.length ?? 0, timerFirst ? 0 : 1);
      assert.deepEqual(
        result.userTasks.map(({ bpmnElementId }) => bpmnElementId),
        timerFirst ? [] : ["ChooseInCaller"],
      );
      assert.deepEqual(result.data, request);
      expect.set(id, result);
    }
    await app.close();
    const reopened = await listen(t, {
      transactions: durable.transactions,
      serviceHandlers,
    });
    const reader = await signIn(reopened.origin, "admin");
    for (const [id, expected] of expect)
      assert.deepEqual(
        await json<Instance>(await reader("GET", `/instances/${id}`)),
        expected,
      );
    assert.equal(calls.length, 2);
  });

  test("a fault validates the input versions and preserves a concurrent output update", async (t) => {
    const durable = await openStorage(await storage(t));
    t.onTestFinished(durable.close);
    const { calls, serviceHandlers } = gatedHandler();
    const { origin } = await listen(t, {
      transactions: durable.transactions,
      serviceHandlers,
    });
    t.onTestFinished(() => {
      for (const entry of calls) entry.reply();
    });
    const admin = await signIn(origin, "admin");
    const root = await json<Deployment>(
      await admin("POST", "/deployments", { bpmn, schemaFiles }),
      201,
    );
    for (const [field, state] of [
      ["requestedSlot", "conflict"],
      ["confirmedReservation", "faulted"],
    ] as const) {
      const { id } = await start(admin, root, request);
      const reply = await vi.waitFor(() => {
        const call = calls.find(({ instanceId }) => instanceId === id);
        assert.ok(call);
        return call.reply;
      });
      await Effect.runPromise(
        durable.transactions.run((tx) =>
          Effect.gen(function* () {
            const record = yield* getProcessInstance(tx, id);
            const version = yield* getModelVersion(tx, root.versionId);
            assert.ok(record && version);
            const { workflow } = yield* loadModelExecution(tx, version);
            const progressed = applyResult(
              record,
              [{ name: field, kind: "string", target: field }],
              { [field]: "updated" },
              workflow,
              workflow.restore(record.workflowSnapshot),
              undefined,
            );
            yield* saveProcessInstance(tx, progressed);
          }),
        ),
      );
      reply();
      const instance = await settled(admin, id, state);
      assert.equal(instance.data[field], "updated");
      assert.equal(
        instance.modeledErrors?.length ?? 0,
        state === "faulted" ? 1 : 0,
      );
      assert.deepEqual(
        instance.userTasks.map(({ bpmnElementId }) => bpmnElementId),
        state === "faulted" ? ["ChooseAnotherSlot"] : [],
      );
      assert.equal(instance.issues.length, state === "conflict" ? 1 : 0);
    }
  });

  test("recovers before and after fault acceptance and ignores a superseded reply", async (t) => {
    const durable = await openStorage(await storage(t));
    t.onTestFinished(durable.close);
    const { calls, serviceHandlers } = gatedHandler();
    const options = { transactions: durable.transactions, serviceHandlers };
    const first = await createServer(options);
    t.onTestFinished(async () => {
      for (const entry of calls) entry.reply();
      await first.close();
    });
    const origin = await first.listen({ host: "127.0.0.1", port: 0 });
    const admin = await signIn(origin, "admin");
    const root = await json<Deployment>(
      await admin("POST", "/deployments", { bpmn, schemaFiles }),
      201,
    );
    const { id } = await start(admin, root, request);
    const old = await vi.waitFor(() => {
      assert.ok(calls[0]);
      return calls[0];
    });
    const running = await settled(admin, id, "running");
    const [execution] = running.serviceTasks;
    assert.ok(execution?.attempts[0]);

    // A recovered worker sees the committed claim without an accepted result.
    const second = await createServer(options);
    t.onTestFinished(second.close);
    const replacement = await signIn(
      await second.listen({ host: "127.0.0.1", port: 0 }),
      "admin",
    );
    const recovered = await settled(replacement, id, "unknown");
    assert.equal(calls.length, 1);
    assert.equal(recovered.modeledErrors, undefined);
    assert.deepEqual(recovered.userTasks, []);
    const retry = `/service-tasks/${execution.id}/attempts`;
    const attempt = await json<{ id: string }>(
      await replacement("POST", retry),
      201,
    );
    assert.notEqual(attempt.id, execution.attempts[0].id);
    const current = await vi.waitFor(() => {
      assert.ok(calls[1]);
      return calls[1];
    });
    old.reply();
    await first.close();
    const before = await settled(replacement, id, "running");
    assert.equal(before.modeledErrors, undefined);
    assert.deepEqual(before.userTasks, []);
    current.reply();
    const accepted = await settled(replacement, id, "faulted");
    assert.deepEqual(
      accepted.serviceTasks[0]?.attempts.map(({ id, state }) => [id, state]),
      [
        [execution.attempts[0].id, "unknown"],
        [attempt.id, "faulted"],
      ],
    );
    assert.equal(
      accepted.modeledErrors?.[0]?.source.serviceAttemptId,
      attempt.id,
    );
    assert.equal(accepted.modeledErrors?.length, 1);
    await problem(await replacement("POST", retry), 409, "service-not-active");
    await second.close();

    const reopened = await listen(t, options);
    const reader = await signIn(reopened.origin, "admin");
    assert.deepEqual(await settled(reader, id, "faulted"), accepted);
    assert.equal(calls.length, 2);
  });

  test("a modeled reselection opens a new service execution instead of retrying the faulted attempt", async (t) => {
    const model = bpmn
      .replace(
        '<bpmn:startEvent id="Start" />',
        '<bpmn:startEvent id="Start" />\n    <bpmn:exclusiveGateway id="SelectSlot" />',
      )
      .replace(
        'sourceRef="Start" targetRef="Reserve" />',
        'sourceRef="Start" targetRef="SelectSlot" />\n    <bpmn:sequenceFlow id="ReserveSelected" sourceRef="SelectSlot" targetRef="Reserve" />',
      )
      .replace(/ *<bpmn:endEvent id="Replanned" \/>\n/u, "")
      .replace(
        'sourceRef="ChooseAnotherSlot" targetRef="Replanned"',
        'sourceRef="ChooseAnotherSlot" targetRef="SelectSlot"',
      )
      .replace(
        '<bpmn:userTask id="ChooseAnotherSlot" name="Choose another delivery slot">',
        `<bpmn:userTask id="ChooseAnotherSlot" name="Choose another delivery slot">
      <bpmn:ioSpecification>
        <bpmn:dataOutput id="AnotherSlot" name="slotId" itemSubjectRef="tns:Text" />
        <bpmn:inputSet />
        <bpmn:outputSet><bpmn:dataOutputRefs>AnotherSlot</bpmn:dataOutputRefs></bpmn:outputSet>
      </bpmn:ioSpecification>
      <bpmn:dataOutputAssociation>
        <bpmn:sourceRef>AnotherSlot</bpmn:sourceRef>
        <bpmn:targetRef>requestedSlot</bpmn:targetRef>
      </bpmn:dataOutputAssociation>`,
      );
    const handler = defineServiceHandler(ports, ({ slotId }) =>
      slotId.value === "a"
        ? fault(closed)
        : { reservationId: { kind: "string", value: slotId.value } },
    );
    const { origin } = await listen(t, {
      storage: await storage(t),
      serviceHandlers: new Map([["reserve-slot", handler]]),
    });
    const admin = await signIn(origin, "admin");
    const reviewer = await signIn(origin, "reviewer");
    const root = await json<Deployment>(
      await admin("POST", "/deployments", { bpmn: model, schemaFiles }),
      201,
    );
    const { id } = await start(admin, root, request);
    const before = await settled(admin, id, "faulted");
    const [first] = before.serviceTasks;
    const [task] = before.userTasks;
    assert.ok(first && task);
    const attempt = await json<{ currentAttempt: { id: string } }>(
      await reviewer("POST", `/tasks/${task.id}/claim`),
    );
    await json(
      await reviewer("POST", `/tasks/${task.id}/complete`, {
        attemptId: attempt.currentAttempt.id,
        result: { slotId: "b" },
      }),
    );
    const after = await vi.waitFor(async () => {
      const instance = await json<Instance>(
        await admin("GET", `/instances/${id}`),
      );
      assert.equal(instance.status, "completed");
      return instance;
    });
    const completed = after.serviceTasks.find(
      ({ state }) => state === "completed",
    );
    assert.ok(completed);
    assert.notEqual(completed.id, first.id);
    assert.equal(completed.attempts.length, 1);
    assert.deepEqual(
      after.serviceTasks.find(({ id }) => id === first.id),
      first,
    );
    assert.deepEqual(after.modeledErrors, before.modeledErrors);
    assert.equal(after.data.confirmedReservation, "b");
  });
});
