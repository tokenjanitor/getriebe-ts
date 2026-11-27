import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BPMN_NAMESPACE } from "@getriebe/bpmn";
import type { FastifyInstance } from "fastify";
import { createServer, type StorageOptions } from "../src/index.ts";
import {
  type ClientSession,
  loginSession,
  sessionHeaders,
} from "../test-support/session-client.ts";

const language =
  "https://tokenjanitor.github.io/getriebe/languages/expression/v1";
const start = '<bpmn:startEvent id="start"/>';
const end = '<bpmn:endEvent id="complete"/>';
const flow = (id: string, from: string, to: string) =>
  `<bpmn:sequenceFlow id="${id}" sourceRef="${from}" targetRef="${to}"/>`;

function xml(namespace: string, nodes: string, root = ""): string {
  return `<bpmn:definitions xmlns:bpmn="${BPMN_NAMESPACE}" xmlns:xsd="http://www.w3.org/2001/XMLSchema"
    targetNamespace="${namespace}" expressionLanguage="${language}">
    ${root}<bpmn:process id="orders" isExecutable="true">${nodes}</bpmn:process>
  </bpmn:definitions>`;
}

function singleRoute(
  namespace: string,
  field?: { name: string; type: string },
): string {
  const root =
    field === undefined
      ? ""
      : `<bpmn:itemDefinition id="FieldType" structureRef="xsd:${field.type}"/>`;
  const data =
    field === undefined
      ? ""
      : `<bpmn:dataObject id="${field.name}" itemSubjectRef="FieldType"/>`;
  return xml(
    namespace,
    data + start + end + flow("toEnd", "start", "complete"),
    root,
  );
}

interface InstanceView {
  id: string;
  modelId: string;
  versionId: string;
  status: "active" | "completed";
}

function client(app: FastifyInstance, session: ClientSession) {
  const headers = sessionHeaders(session);
  return {
    get: (url: string) =>
      app.inject({ method: "GET", url: `/api/v1${url}`, headers }),
    post: (url: string, payload?: object) =>
      app.inject({
        method: "POST",
        url: `/api/v1${url}`,
        headers,
        ...(payload === undefined ? {} : { payload }),
      }),
    deploy: async (payload: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/deployments",
        headers: { ...headers, "Content-Type": "application/xml" },
        payload,
      });
      assert.equal(response.statusCode, 201, response.payload);
      return response.json<{ modelId: string; versionId: string }>();
    },
  };
}

function problem(
  response: { statusCode: number; json<T>(): T },
  status: number,
  kind: string,
) {
  assert.equal(response.statusCode, status, JSON.stringify(response.json()));
  assert.ok(response.json<{ type: string }>().type.endsWith(`/${kind}`));
}

test("explicit process start uses the selected older schema and keeps its version across archive and restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "getriebe-instances-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = {
    kind: "sqlite",
    path: join(directory, "store.sqlite"),
  } as const;
  const app = await createServer({ storage });
  let firstVersionId: string;
  let oldId: string;
  try {
    const actor = client(app, await loginSession(app, "admin"));
    const starter = client(app, await loginSession(app, "requester"));
    const unrelated = client(app, await loginSession(app, "reviewer"));

    const namespace = "urn:order-start";
    const first = await actor.deploy(
      singleRoute(namespace, { name: "amount", type: "decimal" }),
    );
    const second = await actor.deploy(
      singleRoute(namespace, { name: "urgent", type: "boolean" }),
    );
    assert.equal(first.modelId, second.modelId);
    firstVersionId = first.versionId;
    const startRoute = `/models/${first.modelId}/instances`;

    problem(await unrelated.post(startRoute, {}), 403, "forbidden");
    problem(
      await starter.post(startRoute, { data: { amount: "19.00" } }),
      422,
      "invalid-data",
    );
    problem(
      await starter.post(startRoute, { data: null }),
      422,
      "invalid-data",
    );

    const pinned = await starter.post(startRoute, {
      versionId: firstVersionId,
      data: { amount: "+0009007199254740992.30" },
    });
    assert.equal(pinned.statusCode, 201, pinned.payload);
    const old = pinned.json<InstanceView>();
    oldId = old.id;
    assert.equal(old.versionId, firstVersionId);
    assert.equal(old.status, "completed");
    assert.equal(pinned.headers.location, `/api/v1/instances/${oldId}`);

    const implicit = await starter.post(startRoute, { data: { urgent: true } });
    assert.equal(implicit.statusCode, 201, implicit.payload);
    assert.equal(implicit.json<InstanceView>().versionId, second.versionId);

    assert.equal((await unrelated.get(`/instances/${oldId}`)).statusCode, 404);
    assert.deepEqual((await unrelated.get("/instances")).json(), { items: [] });
    assert.equal((await actor.get(`/instances/${oldId}`)).statusCode, 200);
    assert.deepEqual((await starter.get("/instances?status=active")).json(), {
      items: [],
    });
    const listPath = `/instances?modelId=${first.modelId}&status=completed&limit=1`;
    const page = (await starter.get(listPath)).json<{
      items: InstanceView[];
      nextCursor: string;
    }>();
    const more = (
      await starter.get(`${listPath}&cursor=${page.nextCursor}`)
    ).json<{ items: InstanceView[] }>();
    assert.equal(page.items.length, 1);
    assert.equal(more.items.length, 1);
    assert.notEqual(page.items[0]?.id, more.items[0]?.id);
    assert.equal(
      (await starter.get(`/instances?limit=1&cursor=${page.nextCursor}`))
        .statusCode,
      400,
    );

    const archive = await actor.post(
      `/model-versions/${firstVersionId}/archive`,
    );
    assert.equal(archive.statusCode, 204, archive.payload);
    problem(
      await starter.post(startRoute, { versionId: firstVersionId }),
      409,
      "model-version-archived",
    );
    assert.equal(
      (await starter.get(`/model-versions/${firstVersionId}`)).statusCode,
      200,
    );
  } finally {
    await app.close();
  }

  const restarted = await createServer({ storage });
  try {
    const starter = client(
      restarted,
      await loginSession(restarted, "requester"),
    );
    const response = await starter.get(`/instances/${oldId}`);
    assert.equal(response.statusCode, 200, response.payload);
    const { versionId, status, data, userTasks, serviceTasks } = response.json<
      InstanceView & {
        data: Record<string, string | boolean>;
        userTasks: unknown[];
        serviceTasks: unknown[];
      }
    >();
    assert.equal(versionId, firstVersionId);
    assert.equal(status, "completed");
    assert.deepEqual(data, { amount: "9007199254740992.3" });
    assert.deepEqual(userTasks, []);
    assert.deepEqual(serviceTasks, []);
    assert.equal(
      (await starter.get(`/model-versions/${firstVersionId}`)).statusCode,
      200,
    );
  } finally {
    await restarted.close();
  }
});

test("instance creation can succeed with a visible execution issue while keeping coarse active status", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.after(() => app.close());
  const administrator = client(app, await loginSession(app, "admin"));
  const starter = client(app, await loginSession(app, "requester"));
  const definition = xml(
    "urn:order-approval-action",
    '<bpmn:dataObject id="approved" itemSubjectRef="Flag"/>' +
      start +
      end +
      '<bpmn:endEvent id="rejected"/><bpmn:exclusiveGateway id="choose" default="fallback"/>' +
      flow("toChoice", "start", "choose") +
      '<bpmn:sequenceFlow id="accepted" sourceRef="choose" targetRef="complete"><bpmn:conditionExpression>approved</bpmn:conditionExpression></bpmn:sequenceFlow>' +
      flow("fallback", "choose", "rejected"),
    '<bpmn:itemDefinition id="Flag" structureRef="xsd:boolean"/>',
  );
  const { modelId } = await administrator.deploy(definition);
  const response = await starter.post(`/models/${modelId}/instances`, {});
  assert.equal(response.statusCode, 201, response.payload);
  const { status, id } = response.json<InstanceView>();
  assert.equal(status, "active");
  const detail = await starter.get(`/instances/${id}`);
  assert.match(detail.payload, /"bpmnElementId":"choose"/);
  assert.match(detail.payload, /condition-error/);
});

async function archiveRace(storage: StorageOptions): Promise<void> {
  const app = await createServer({ storage });
  try {
    const administrator = client(app, await loginSession(app, "admin"));
    const starter = client(app, await loginSession(app, "requester"));
    const { modelId, versionId } = await administrator.deploy(
      singleRoute(`urn:race:${randomUUID()}`),
    );
    const startRoute = `/models/${modelId}/instances`;
    const archiveRoute = `/model-versions/${versionId}/archive`;
    const [started, archived] = await Promise.all([
      starter.post(startRoute, { versionId }),
      administrator.post(archiveRoute),
    ]);
    if (archived.statusCode === 409) {
      const retry = await administrator.post(archiveRoute);
      assert.equal(retry.statusCode, 204, retry.payload);
    } else {
      assert.equal(archived.statusCode, 204, archived.payload);
    }
    problem(
      await starter.post(startRoute, { versionId }),
      409,
      "model-version-archived",
    );
    problem(await starter.post(startRoute, {}), 409, "no-startable-version");

    if (started.statusCode === 201) {
      const { id } = started.json<InstanceView>();
      const existing = await starter.get(`/instances/${id}`);
      assert.equal(existing.statusCode, 200, existing.payload);
      assert.equal(existing.json<InstanceView>().versionId, versionId);
    } else {
      assert.equal(started.statusCode, 409, started.payload);
      assert.match(
        started.json<{ type: string }>().type,
        /\/(model-version-archived|storage-conflict)$/u,
      );
      assert.deepEqual(
        (await starter.get(`/instances?modelId=${modelId}`)).json(),
        { items: [] },
      );
    }
  } finally {
    await app.close();
  }
}

test("archival and concurrent start have a serial outcome on SQLite", () =>
  archiveRace({ kind: "sqlite", path: ":memory:" }));

const postgresUrl = process.env.GETRIEBE_TEST_PROCESS_START_POSTGRES_URL;
test("archival and concurrent start have a serial outcome on PostgreSQL", {
  skip:
    postgresUrl === undefined
      ? "Set the URL of a disposable PostgreSQL test database"
      : false,
}, async () => {
  if (postgresUrl !== undefined)
    await archiveRace({ kind: "postgres", connectionString: postgresUrl });
});
