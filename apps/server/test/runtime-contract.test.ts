import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BPMN_NAMESPACE } from "@getriebe/bpmn";
import { test } from "vitest";
import { launchCli } from "../test-support/cli-fixture.ts";
import { json, problem, signIn } from "../test-support/http-client.ts";
import { profile } from "../test-support/pool-order.ts";
import { durableStorageSuite, listen } from "../test-support/server-fixture.ts";

durableStorageSuite("CLI storage profiles", (storage) => {
  test("non-demo bootstraps exactly one admin and keeps its identity on restart", async (t) => {
    const settings = await storage(t);
    const first = await launchCli(t, settings, false);
    const admin = await signIn(await first.origin(), "admin");
    const before = await profile(admin);
    const firstUsers = await json<{ items: { id: string }[] }>(
      await admin("GET", "/users"),
    );
    assert.deepEqual(
      firstUsers.items.map(({ id }) => id),
      [before.user.id],
    );
    await first.stop();

    const second = await launchCli(t, settings, false);
    const reopened = await signIn(await second.origin(), "admin");
    assert.deepEqual(await profile(reopened), before);
    const secondUsers = await json<{ items: { id: string }[] }>(
      await reopened("GET", "/users"),
    );
    assert.deepEqual(
      secondUsers.items.map(({ id }) => id),
      [before.user.id],
    );
    await second.stop();
  });

  test("an unusable store exits with a startup diagnostic", async (t) => {
    const settings = await storage(t);
    const unavailable = async () => {
      if (settings.kind === "postgres") {
        assert.ok(settings.connectionString);
        const wrong = new URL(settings.connectionString);
        wrong.pathname = `/missing_${randomUUID().replaceAll("-", "")}`;
        return { kind: "postgres", connectionString: wrong.href } as const;
      }
      assert.ok(settings.path);
      await writeFile(settings.path, "not a directory");
      return {
        kind: "sqlite",
        path: join(settings.path, "store.sqlite"),
      } as const;
    };
    const failed = await launchCli(t, await unavailable(), false);
    const exit = await failed.exited();
    assert.deepEqual(exit, { code: 1, signal: null });
    assert.match(
      failed.output(),
      /Getriebe startup failed:.*(?:SQLite|PostgreSQL)/,
    );
    assert.doesNotMatch(failed.output(), /Getriebe listening/);
  });
});

test("each in-memory CLI gets its own fresh bootstrap", async (t) => {
  const storage = { kind: "sqlite", path: ":memory:" } as const;
  const first = await launchCli(t, storage, false);
  const before = await profile(await signIn(await first.origin(), "admin"));
  await first.stop();
  const second = await launchCli(t, storage, false);
  const after = await profile(await signIn(await second.origin(), "admin"));
  assert.notEqual(after.user.id, before.user.id);
  assert.deepEqual(after.roles, before.roles);
  await second.stop();
});

test("a runtime problem reaches the admin overview without private process data", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const xml = `<definitions xmlns="${BPMN_NAMESPACE}" xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:test:problem-overview" expressionLanguage="https://tokenjanitor.github.io/getriebe/languages/expression/v1">
    <itemDefinition id="Flag" structureRef="xs:boolean"/>
    <itemDefinition id="Text" structureRef="xs:string"/>
    <process id="brokenChoice" isExecutable="true">
      <dataObject id="approved" itemSubjectRef="Flag"/>
      <dataObject id="secret" itemSubjectRef="Text"/>
      <startEvent id="start"/><endEvent id="yes"/><endEvent id="no"/>
      <exclusiveGateway id="choose" default="fallback"/>
      <sequenceFlow id="open" sourceRef="start" targetRef="choose"/>
      <sequenceFlow id="accepted" sourceRef="choose" targetRef="yes"><conditionExpression>approved</conditionExpression></sequenceFlow>
      <sequenceFlow id="fallback" sourceRef="choose" targetRef="no"/>
    </process>
  </definitions>`;
  const { modelId } = await json<{ modelId: string }>(
    await admin("POST", "/deployments", xml),
    201,
  );
  const secret = "private-fixture-value";
  const { id } = await json<{ id: string }>(
    await requester("POST", `/models/${modelId}/instances`, {
      data: { secret },
    }),
    201,
  );
  const detail = await json<{ status: string; data: { secret: string } }>(
    await requester("GET", `/instances/${id}`),
  );
  assert.equal(detail.status, "active");
  assert.equal(detail.data.secret, secret);

  const { items } = await json<{
    items: { instanceId: string; bpmnElementId: string; type: string }[];
  }>(await admin("GET", "/admin/problems"));
  assert.equal(items.length, 1);
  assert.equal(items[0]?.instanceId, id);
  assert.equal(items[0]?.bpmnElementId, "choose");
  assert.ok(items[0]?.type.endsWith("/condition-error"));
  assert.doesNotMatch(
    JSON.stringify(items),
    /private-fixture-value|diagnostics/,
  );
  await problem(await requester("GET", "/admin/problems"), 403, "forbidden");
});
