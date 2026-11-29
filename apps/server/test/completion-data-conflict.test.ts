import assert from "node:assert/strict";
import { BPMN_NAMESPACE } from "@getriebe/bpmn";
import { test } from "vitest";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { listen } from "./fixture.ts";

function writesAmount(id: string) {
  return `<userTask id="${id}">
    <potentialOwner id="${id}Owner"><resourceRef>reviewer</resourceRef></potentialOwner>
    <ioSpecification>
      <dataInput id="${id}Input" name="initialAmount" itemSubjectRef="AmountType"/>
      <dataOutput id="${id}Output" name="revisedAmount" itemSubjectRef="AmountType"/>
      <inputSet><dataInputRefs>${id}Input</dataInputRefs></inputSet>
      <outputSet><dataOutputRefs>${id}Output</dataOutputRefs></outputSet>
    </ioSpecification>
    <dataInputAssociation><sourceRef>amount</sourceRef><targetRef>${id}Input</targetRef></dataInputAssociation>
    <dataOutputAssociation><sourceRef>${id}Output</sourceRef><targetRef>amount</targetRef></dataOutputAssociation>
  </userTask>`;
}

const model = `<definitions xmlns="${BPMN_NAMESPACE}" xmlns:xs="http://www.w3.org/2001/XMLSchema"
  targetNamespace="urn:effect-completion">
  <itemDefinition id="AmountType" structureRef="xs:long"/>
  <resource id="reviewer"/>
  <process id="parallel-amounts" isExecutable="true">
    <dataObject id="amount" itemSubjectRef="AmountType"/>
    <startEvent id="begin"/><endEvent id="done"/>
    <parallelGateway id="split"/><parallelGateway id="join"/>
    ${writesAmount("left")}
    ${writesAmount("right")}
    <sequenceFlow id="f1" sourceRef="begin" targetRef="split"/>
    <sequenceFlow id="f2" sourceRef="split" targetRef="left"/>
    <sequenceFlow id="f3" sourceRef="split" targetRef="right"/>
    <sequenceFlow id="f4" sourceRef="left" targetRef="join"/>
    <sequenceFlow id="f5" sourceRef="right" targetRef="join"/>
    <sequenceFlow id="f6" sourceRef="join" targetRef="done"/>
  </process>
</definitions>`;

const scoped = ["left", "right"].reduce(
  (xml, id) =>
    xml
      .replace(
        writesAmount(id),
        `<subProcess id="${id}Scope">
    <startEvent id="${id}Started"/>
    ${writesAmount(id)}
    <endEvent id="${id}Done"/>
    <sequenceFlow id="${id}IN" sourceRef="${id}Started" targetRef="${id}"/>
    <sequenceFlow id="${id}OUT" sourceRef="${id}" targetRef="${id}Done"/>
  </subProcess>`,
      )
      .replace(
        `sourceRef="split" targetRef="${id}"`,
        `sourceRef="split" targetRef="${id}Scope"`,
      )
      .replace(
        `sourceRef="${id}" targetRef="join"`,
        `sourceRef="${id}Scope" targetRef="join"`,
      ),
  model,
);

durableStorageSuite("Effect task completion data conflict", (storage) => {
  for (const [kind, xml] of [
    ["flat", model],
    ["embedded", scoped],
  ] as const) {
    test(`an invalid result rolls back and a stale result commits its audit in ${kind} branches`, async (t) => {
      const { origin } = await listen(t, { storage: await storage(t) });
      const admin = await signIn(origin, "admin");
      const reviewer = await signIn(origin, "reviewer");
      const { modelId } = await json<{ modelId: string }>(
        await admin("POST", "/deployments", xml),
        201,
      );
      const { id: instanceId } = await json<{ id: string }>(
        await admin("POST", `/models/${modelId}/instances`, {
          data: { amount: "23" },
        }),
        201,
      );
      const {
        items: [first, second],
      } = await json<{ items: { id: string }[] }>(
        await reviewer("GET", `/worklist?instanceId=${instanceId}`),
      );
      assert.ok(first && second);
      const claim = async (id: string) => {
        const {
          currentAttempt: { id: attemptId },
        } = await json<{
          currentAttempt: { id: string };
        }>(await reviewer("POST", `/tasks/${id}/claim`));
        return attemptId;
      };
      const firstAttempt = await claim(first.id);
      const staleAttempt = await claim(second.id);
      const complete = (id: string, attemptId: string, revisedAmount: string) =>
        reviewer("POST", `/tasks/${id}/complete`, {
          attemptId,
          result: { revisedAmount },
        });
      const history = async (id: string) => {
        const { items } = await json<{ items: { event: string }[] }>(
          await reviewer("GET", `/tasks/${id}/history`),
        );
        return items.map(({ event }) => event);
      };
      await problem(
        await complete(first.id, firstAttempt, "nonnumeric"),
        422,
        "invalid-data",
      );
      assert.deepEqual(await history(first.id), ["created", "claimed"]);
      await json(await complete(first.id, firstAttempt, "24"));

      await problem(
        await complete(second.id, staleAttempt, "25"),
        409,
        "data-conflict",
      );
      assert.deepEqual(await history(second.id), [
        "created",
        "claimed",
        "data_conflict",
      ]);
      const { id: fresh } = await json<{ id: string }>(
        await reviewer("POST", `/tasks/${second.id}/attempts`),
        201,
      );
      await problem(
        await complete(second.id, staleAttempt, "25"),
        409,
        "task-attempt-not-current",
      );
      await json(await complete(second.id, fresh, "25"));
      const { status, data } = await json<{ status: string; data: object }>(
        await admin("GET", `/instances/${instanceId}`),
      );
      assert.deepEqual(
        { status, data },
        { status: "completed", data: { amount: "25" } },
      );
    });
  }
});
