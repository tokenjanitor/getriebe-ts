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

const xml = `<definitions xmlns="${BPMN_NAMESPACE}" targetNamespace="urn:effect-model-lifecycle">
  <process id="once" isExecutable="true">
    <startEvent id="start"/>
    <endEvent id="end"/>
    <sequenceFlow id="next" sourceRef="start" targetRef="end"/>
  </process>
</definitions>`;

durableStorageSuite("Effect model lifecycle", (storage) => {
  test("an archived version rejects starts until reactivated and records each transition once", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    const requester = await signIn(origin, "requester");
    const { modelId, versionId } = await json<{
      modelId: string;
      versionId: string;
    }>(await admin("POST", "/deployments", xml), 201);
    const instances = `/models/${modelId}/instances`;
    const version = `/model-versions/${versionId}`;
    const start = () => requester("POST", instances, { versionId });
    const { id: previousId } = await json<{ id: string }>(await start(), 201);

    assert.equal((await admin("POST", `${version}/archive`)).status, 204);
    await problem(await start(), 409, "model-version-archived");
    await problem(
      await requester("POST", instances, {}),
      409,
      "no-startable-version",
    );
    const previous = await json<{ versionId: string; status: string }>(
      await requester("GET", `/instances/${previousId}`),
    );
    assert.equal(previous.versionId, versionId);
    assert.equal(previous.status, "completed");

    assert.equal((await admin("POST", `${version}/archive`)).status, 204);
    assert.equal((await admin("POST", `${version}/reactivate`)).status, 204);
    assert.equal((await start()).status, 201);
    const { items } = await json<{
      items: { event: string; versionId: string }[];
    }>(await admin("GET", `/models/${modelId}/history`));
    assert.deepEqual(items.map(({ event }) => event).sort(), [
      "archived",
      "deployed",
      "reactivated",
    ]);
    assert.ok(items.every((item) => item.versionId === versionId));
  });
});
