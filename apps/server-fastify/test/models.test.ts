import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BPMN_NAMESPACE } from "@getriebe/bpmn";
import { openSqlite } from "@getriebe/persistence";
import type { FastifyInstance } from "fastify";
import { test } from "vitest";
import { createServer } from "../src/index.ts";
import { selectStartableVersion } from "../src/models/versions.ts";
import {
  type ClientSession,
  injectCsrf,
  sessionHeaders,
} from "../test-support/session-client.ts";

const ns = "urn:ordering";
const language =
  "https://tokenjanitor.github.io/getriebe/languages/expression/v1";
const start = '<bpmn:startEvent id="start"/>';
const end = '<bpmn:endEvent id="end"/>';
const basic = xml(start + end + flow("toEnd", "start", "end"));
const typed = xml(
  `<bpmn:dataObject id="amount" itemSubjectRef="Amount"/>${start}${end}${flow("toEnd", "start", "end")}`,
  '<bpmn:itemDefinition id="Amount" structureRef="xsd:decimal"/>',
);

function xml(flowElements: string, rootElements = ""): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <bpmn:definitions xmlns:bpmn="${BPMN_NAMESPACE}" xmlns:xsd="http://www.w3.org/2001/XMLSchema"
      targetNamespace="${ns}" expressionLanguage="${language}">
      ${rootElements}<bpmn:process id="orders" isExecutable="true">${flowElements}</bpmn:process>
    </bpmn:definitions>\n`;
}

function flow(id: string, source: string, target: string, condition?: string) {
  return `<bpmn:sequenceFlow id="${id}" sourceRef="${source}" targetRef="${target}">
    ${condition === undefined ? "" : `<bpmn:conditionExpression>${condition}</bpmn:conditionExpression>`}
    </bpmn:sequenceFlow>`;
}

async function login(app: FastifyInstance, name: string, password = name) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/login",
    headers: sessionHeaders(await injectCsrf(app)),
    payload: { username: name, password },
  });
  assert.equal(response.statusCode, 200, response.payload);
  const cookie = response.cookies.find(
    ({ name }) => name === "getriebe_session",
  );
  assert.ok(cookie);
  return injectCsrf(app, `${cookie.name}=${cookie.value}`);
}

function client(app: FastifyInstance, session: ClientSession) {
  const headers = sessionHeaders(session);
  return {
    get: (route: string) =>
      app.inject({ method: "GET", url: `/api/v1${route}`, headers }),
    post: (route: string, payload?: object) =>
      app.inject({
        method: "POST",
        url: `/api/v1${route}`,
        headers,
        ...(payload === undefined ? {} : { payload }),
      }),
    patch: (route: string, payload: object) =>
      app.inject({
        method: "PATCH",
        url: `/api/v1${route}`,
        headers,
        payload,
      }),
    delete: (route: string) =>
      app.inject({ method: "DELETE", url: `/api/v1${route}`, headers }),
    xml: (route: string, payload: string) =>
      app.inject({
        method: "POST",
        url: `/api/v1${route}`,
        headers: { ...headers, "content-type": "application/xml" },
        payload,
      }),
  };
}

interface Deployment {
  id: string;
  modelId: string;
  versionId: string;
  versionNumber: number;
  deployedAt: string;
  validation: {
    deployable: boolean;
    checkerVersion: string;
    structure: string;
    diagnostics: { severity: string; code: string }[];
    behavioralChecks: { result: string }[];
  };
}

test("preflight and deployment report the same strict XML and behavior decisions without writing rejected models", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
    modelRegistry: {
      availableCapabilities: new Set([
        "sequence",
        "xor",
        "expressions",
        "typed-data",
      ]),
    },
  });
  t.onTestFinished(() => app.close());
  const actor = client(app, await login(app, "admin"));
  const starter = client(app, await login(app, "requester"));
  assert.equal(
    (await starter.xml("/model-validations", basic)).statusCode,
    403,
  );
  assert.equal((await starter.xml("/deployments", basic)).statusCode, 403);
  assert.equal(
    (await actor.post("/deployments", { xml: basic })).statusCode,
    415,
  );
  assert.equal(
    (await actor.xml("/model-validations", "<broken>")).statusCode,
    400,
  );
  assert.equal((await actor.xml("/deployments", "<broken>")).statusCode, 400);

  const deadlocking = xml(
    start +
      end +
      '<bpmn:endEvent id="other"/><bpmn:exclusiveGateway id="choose"/>' +
      flow("enter", "start", "choose") +
      flow("first", "choose", "end", "false") +
      flow("second", "choose", "other", "false"),
  );
  const preflight = await actor.xml("/model-validations", deadlocking);
  const rejected = await actor.xml("/deployments", deadlocking);
  assert.equal(preflight.statusCode, 200, preflight.payload);
  assert.equal(rejected.statusCode, 422, rejected.payload);
  assert.match(
    rejected.headers["content-type"] ?? "",
    /^application\/problem\+json/,
  );
  assert.match(rejected.json<{ type: string }>().type, /\/invalid-model$/);
  const report = preflight.json<Deployment["validation"]>();
  assert.equal(report.deployable, false);
  assert.equal(report.structure, "valid");
  assert.ok(
    report.behavioralChecks.some(({ result }) => result === "violated"),
  );
  assert.deepEqual(rejected.json<Deployment>().validation, report);
  assert.deepEqual((await actor.get("/models")).json(), { items: [] });
  const capabilityReport = await actor.get("/capabilities");
  assert.equal(capabilityReport.statusCode, 200, capabilityReport.payload);
  const { features } = capabilityReport.json<{
    features: { id: string; status: string }[];
  }>();
  assert.equal(
    features.find(({ id }) => id === "user-task")?.status,
    "unsupported",
  );
  const task =
    '<bpmn:userTask id="review"><bpmn:potentialOwner><bpmn:resourceRef>reviewer</bpmn:resourceRef></bpmn:potentialOwner></bpmn:userTask>';
  const withUserTask = xml(
    start +
      task +
      end +
      flow("toReview", "start", "review") +
      flow("toEnd", "review", "end"),
    '<bpmn:resource id="reviewer"/>',
  );
  const capabilityMismatch = await actor.xml(
    "/model-validations",
    withUserTask,
  );
  const capabilityValidation =
    capabilityMismatch.json<Deployment["validation"]>();
  assert.equal(capabilityValidation.structure, "valid");
  assert.equal(capabilityValidation.deployable, false);
  assert.ok(
    capabilityValidation.diagnostics.some(
      ({ code }) => code === "missing-capability",
    ),
  );
  const valid = await actor.xml("/model-validations", basic);
  assert.equal(valid.json<Deployment["validation"]>().deployable, true);
  assert.deepEqual((await actor.get("/models")).json(), { items: [] });
});

test("concurrent deployments are distinct and start selection and model data survive archival and restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "getriebe-models-"));
  const path = join(dir, "database.sqlite");
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const persistence = await openSqlite({ path });
  const app = await createServer({
    persistence,
    modelRegistry: { behaviorLimits: { maxStates: 1 } },
  });
  try {
    const actor = client(app, await login(app, "admin"));
    const responses = await Promise.all([
      actor.xml("/deployments", typed),
      actor.xml("/deployments", typed),
    ]);
    const [first, second] = responses
      .map((response) => {
        assert.equal(response.statusCode, 201, response.payload);
        const result = response.json<Deployment>();
        assert.equal(
          response.headers.location,
          `/api/v1/deployments/${result.id}`,
        );
        assert.ok(
          result.validation.diagnostics.some(
            ({ severity }) => severity === "warning",
          ),
        );
        return result;
      })
      .sort((a, b) => a.versionNumber - b.versionNumber);
    assert.ok(first && second);
    assert.equal(first.modelId, second.modelId);
    assert.notEqual(first.versionId, second.versionId);
    assert.deepEqual([first.versionNumber, second.versionNumber], [1, 2]);
    assert.deepEqual(
      (await actor.get(`/deployments/${first.id}`)).json(),
      first,
    );

    const byNamespace = await actor.xml(
      "/deployments",
      basic.replace(ns, "urn:another"),
    );
    assert.equal(byNamespace.statusCode, 201, byNamespace.payload);
    assert.notEqual(byNamespace.json<Deployment>().modelId, first.modelId);
    const modelPath = `/models/${first.modelId}`;
    const versionPath = `/model-versions/${second.versionId}`;
    assert.equal(
      (await actor.get(modelPath)).json<{ defaultVersionId: string }>()
        .defaultVersionId,
      second.versionId,
    );
    const selected = await persistence.transaction((tx) =>
      selectStartableVersion(tx, first.modelId, first.versionId),
    );
    assert.equal(selected.id, first.versionId);
    assert.equal((await actor.get(`${versionPath}/bpmn`)).body, typed);
    assert.deepEqual(
      (await actor.get(`${versionPath}/start-data-schema`)).json(),
      {
        modelId: first.modelId,
        versionId: second.versionId,
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          additionalProperties: false,
          required: [],
          properties: {
            amount: { type: "string", "x-getriebe-type": "decimal" },
          },
        },
      },
    );

    const page = (await actor.get(`${modelPath}/versions?limit=1`)).json<{
      items: object[];
      nextCursor: string;
    }>();
    assert.equal(page.items.length, 1);
    assert.ok(page.nextCursor);
    assert.equal(
      (
        await actor.get(
          `${modelPath}/versions?includeArchived=true&cursor=${page.nextCursor}`,
        )
      ).statusCode,
      400,
    );
    for (let repeat = 0; repeat < 2; repeat++)
      assert.equal(
        (await actor.post(`${versionPath}/archive`)).statusCode,
        204,
      );
    await assert.rejects(
      persistence.transaction((tx) =>
        selectStartableVersion(tx, first.modelId, second.versionId),
      ),
      { status: 409, kind: "model-version-archived" },
    );
    assert.equal(
      (await actor.get(modelPath)).json<{ defaultVersionId: string }>()
        .defaultVersionId,
      first.versionId,
    );
    assert.equal(
      (await actor.get(`${modelPath}/versions`)).json<{ items: object[] }>()
        .items.length,
      1,
    );
    assert.equal(
      (await actor.get(`${modelPath}/versions?includeArchived=true`)).json<{
        items: object[];
      }>().items.length,
      2,
    );
    for (let repeat = 0; repeat < 2; repeat++)
      assert.equal(
        (await actor.post(`${versionPath}/reactivate`)).statusCode,
        204,
      );
    const events = (await actor.get(`${modelPath}/history`)).json<{
      items: {
        event: string;
        origin: string;
        actor: { displayName: string };
      }[];
    }>();
    assert.equal(
      events.items.filter(({ event }) => event === "archived").length,
      1,
    );
    assert.equal(
      events.items.filter(({ event }) => event === "reactivated").length,
      1,
    );
    assert.ok(
      events.items.every(
        ({ origin, actor }) =>
          origin === "user" && actor.displayName === "Administrator",
      ),
    );
    assert.equal(
      (await actor.get(modelPath)).json<{ defaultVersionId: string }>()
        .defaultVersionId,
      second.versionId,
    );
  } finally {
    await app.close();
    await persistence.close();
  }
  const reopened = await createServer({ storage: { kind: "sqlite", path } });
  try {
    const actor = client(reopened, await login(reopened, "admin"));
    const { items } = (await actor.get("/models")).json<{
      items: {
        bpmnIdentity: { targetNamespace: string };
        defaultVersionId: string;
      }[];
    }>();
    const model = items.find(
      ({ bpmnIdentity }) => bpmnIdentity.targetNamespace === ns,
    );
    assert.ok(model);
    const response = await actor.get(
      `/model-versions/${model.defaultVersionId}/bpmn`,
    );
    assert.equal(response.statusCode, 200, response.payload);
    assert.equal(response.body, typed);
  } finally {
    await reopened.close();
  }
});

test("model mutations require modeling permission while historical reads honor role snapshots and per-version access", async (t) => {
  const authorized = new Set<string>();
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
    modelRegistry: {
      availableCapabilities: new Set(["sequence", "user-task"]),
      async authorizedVersionIds(_tx, actor) {
        return actor.username === "reviewer" ? authorized : new Set();
      },
    },
  });
  t.onTestFinished(() => app.close());
  const admin = client(app, await login(app, "admin"));
  const reviewer = client(app, await login(app, "reviewer"));
  const task =
    '<bpmn:userTask id="review"><bpmn:potentialOwner><bpmn:resourceRef>approver</bpmn:resourceRef></bpmn:potentialOwner></bpmn:userTask>';
  const process = xml(
    start +
      task +
      end +
      flow("toTask", "start", "review") +
      flow("toEnd", "review", "end"),
    '<bpmn:resource id="approver"/>',
  );

  const missing = await admin.xml("/model-validations", process);
  assert.equal(missing.statusCode, 200, missing.payload);
  const report = missing.json<Deployment["validation"]>();
  assert.equal(report.deployable, false);
  assert.ok(
    report.diagnostics.some(({ code }) => code === "unknown-model-role"),
  );
  assert.equal((await admin.xml("/deployments", process)).statusCode, 422);

  assert.equal(
    (await admin.post("/roles", { key: "approver", name: "Original Role" }))
      .statusCode,
    201,
  );
  const deployed = await admin.xml("/deployments", process);
  assert.equal(deployed.statusCode, 201, deployed.payload);
  const version = deployed.json<Deployment>();
  const versionPath = `/model-versions/${version.versionId}`;
  assert.equal(
    (await admin.patch("/roles/approver", { name: "Renamed Role" })).statusCode,
    200,
  );
  assert.equal((await admin.delete("/roles/approver")).statusCode, 409);
  const details = await admin.get(versionPath);
  assert.deepEqual(details.json<{ roleBindings: object[] }>().roleBindings, [
    {
      bpmnResourceId: "approver",
      roleKey: "approver",
      roleName: "Original Role",
    },
  ]);

  assert.equal(
    (
      await admin.post("/users", {
        username: "admin-only",
        password: "strong-example",
        administrator: true,
        permissions: [],
      })
    ).statusCode,
    201,
  );
  const adminOnly = client(
    app,
    await login(app, "admin-only", "strong-example"),
  );
  assert.equal(
    (await adminOnly.get(`/deployments/${version.id}`)).statusCode,
    200,
  );
  assert.equal(
    (await adminOnly.post(`${versionPath}/archive`)).statusCode,
    403,
  );
  assert.equal((await reviewer.get(versionPath)).statusCode, 404);
  assert.equal((await admin.post(`${versionPath}/archive`)).statusCode, 204);
  authorized.add(version.versionId);
  assert.equal((await reviewer.get(`${versionPath}/bpmn`)).body, process);
  assert.equal(
    (await reviewer.get(`/models/${version.modelId}/history`)).statusCode,
    403,
  );
  authorized.clear();
  assert.equal((await reviewer.get(`${versionPath}/bpmn`)).statusCode, 404);
});
