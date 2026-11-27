import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { BPMN_NAMESPACE, EXTENSION_NAMESPACE } from "@getriebe/bpmn";
import type { FastifyInstance } from "fastify";
import { test } from "vitest";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import {
  createServer,
  defineServiceHandler,
  type ServiceHandler,
} from "../src/index.ts";
import {
  type ClientSession,
  injectCsrf,
  sessionHeaders,
} from "../test-support/session-client.ts";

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
const userTask = `<bpmn:userTask id="edit">
  <bpmn:potentialOwner><bpmn:resourceRef>reviewer</bpmn:resourceRef></bpmn:potentialOwner>
  <bpmn:ioSpecification>
    <bpmn:dataOutput id="editOutput" name="changedAmount" itemSubjectRef="Decimal"/>
    <bpmn:inputSet/>
    <bpmn:outputSet><bpmn:dataOutputRefs>editOutput</bpmn:dataOutputRefs></bpmn:outputSet>
  </bpmn:ioSpecification>
  <bpmn:dataOutputAssociation><bpmn:sourceRef>editOutput</bpmn:sourceRef><bpmn:targetRef>amount</bpmn:targetRef></bpmn:dataOutputAssociation>
</bpmn:userTask>`;

function flow(id: string, source: string, target: string): string {
  return `<bpmn:sequenceFlow id="${id}" sourceRef="${source}" targetRef="${target}"/>`;
}

function model(parallel = false): string {
  const body = parallel
    ? '<bpmn:parallelGateway id="split"/><bpmn:parallelGateway id="join"/>' +
      userTask +
      flow("toSplit", "start", "split") +
      flow("toService", "split", "service") +
      flow("toEdit", "split", "edit") +
      flow("serviceJoin", "service", "join") +
      flow("editJoin", "edit", "join") +
      flow("toEnd", "join", "end")
    : flow("toService", "start", "service") + flow("toEnd", "service", "end");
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

async function login(app: FastifyInstance, user: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/login",
    headers: sessionHeaders(await injectCsrf(app)),
    payload: { username: user, password: user },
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
    post: (route: string, body?: object) =>
      app.inject({
        method: "POST",
        url: `/api/v1${route}`,
        headers,
        ...(body === undefined ? {} : { payload: body }),
      }),
    patch: (route: string, payload: object) =>
      app.inject({ method: "PATCH", url: `/api/v1${route}`, headers, payload }),
    xml: (route: string, payload: string) =>
      app.inject({
        method: "POST",
        url: `/api/v1${route}`,
        headers: { ...headers, "content-type": "application/xml" },
        payload,
      }),
  };
}

type Client = ReturnType<typeof client>;
interface Attempt {
  readonly id: string;
  readonly state: string;
  readonly inputs: object;
  readonly result?: object;
  readonly requestedBy?: { readonly id: string; readonly displayName: string };
  readonly diagnostics: readonly { readonly code: string }[];
}
interface Execution {
  readonly id: string;
  readonly state: string;
  readonly attempts: readonly Attempt[];
}
interface Instance {
  readonly id: string;
  readonly status: string;
  readonly data: object;
  readonly serviceTasks: readonly Execution[];
  readonly issues: readonly { readonly serviceExecutionId?: string }[];
}

async function deploy(admin: Client, xml = model()): Promise<string> {
  const response = await admin.xml("/deployments", xml);
  assert.equal(response.statusCode, 201, response.payload);
  return response.json<{ modelId: string }>().modelId;
}

async function started(
  client: Client,
  modelId: string,
  data: object,
): Promise<string> {
  const response = await client.post(`/models/${modelId}/instances`, { data });
  assert.equal(response.statusCode, 201, response.payload);
  return response.json<{ id: string }>().id;
}

async function withState(
  admin: Client,
  id: string,
  state: string,
): Promise<Execution> {
  let last: string | undefined;
  for (let i = 0; i < 150; i++) {
    const response = await admin.get(`/instances/${id}`);
    assert.equal(response.statusCode, 200, response.payload);
    const execution = response.json<Instance>().serviceTasks[0];
    if (execution?.state === state) return execution;
    last = execution?.state;
    await setTimeout(10);
  }
  throw new Error(`Expected service state ${state}, observed ${last}`);
}

const ports = {
  inputs: { amount: "decimal" },
  outputs: { receipt: "string" },
} as const;
const handlers = (handler: ServiceHandler) => new Map([["receipt", handler]]);

test("failed personal assignment after a service handler records one problem without automatic reinvocation", async (t) => {
  let calls = 0;
  let recipient = "unknown";
  const handler = defineServiceHandler(ports, () => {
    calls++;
    return { receipt: { kind: "string", value: recipient } };
  });
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
    serviceHandlers: handlers(handler),
  });
  t.onTestFinished(() => app.close());
  const admin = client(app, await login(app, "admin"));
  const requester = client(app, await login(app, "requester"));
  const { user } = (await requester.get("/profile")).json<{
    user: { id: string };
  }>();
  const xml = model()
    .replace(
      'targetNamespace="urn:service-example"',
      'expressionLanguage="https://tokenjanitor.github.io/getriebe/languages/expression/v1" targetNamespace="urn:service-example"',
    )
    .replace(
      'sourceRef="service" targetRef="end"',
      'sourceRef="service" targetRef="personal"',
    )
    .replace(
      "</bpmn:process>",
      '<bpmn:userTask id="personal"><bpmn:humanPerformer><bpmn:resourceAssignmentExpression><bpmn:formalExpression>receipt</bpmn:formalExpression></bpmn:resourceAssignmentExpression></bpmn:humanPerformer></bpmn:userTask><bpmn:sequenceFlow id="finish" sourceRef="personal" targetRef="end"/></bpmn:process>',
    );
  const instanceId = await started(requester, await deploy(admin, xml), {
    amount: "10",
  });
  const service = await withState(requester, instanceId, "unknown");
  assert.equal(calls, 1);
  const problem = (await requester.get(`/instances/${instanceId}`)).json<
    Instance & {
      issues: {
        type: string;
        serviceExecutionId?: string;
        attemptId?: string;
      }[];
    }
  >();
  assert.equal(problem.issues.length, 1);
  assert.match(problem.issues[0]?.type ?? "", /invalid-task-recipient/);
  assert.equal(problem.issues[0]?.serviceExecutionId, service.id);
  assert.equal(problem.issues[0]?.attemptId, service.attempts.at(-1)?.id);
  await setTimeout(50);
  assert.equal(calls, 1);
  recipient = user.id;
  assert.equal(
    (await admin.post(`/service-tasks/${service.id}/attempts`)).statusCode,
    201,
  );
  await withState(requester, instanceId, "completed");
  const after = (
    await requester.get(`/instances/${instanceId}`)
  ).json<Instance>();
  assert.deepEqual(after.issues, []);
  assert.equal(calls, 2);
  const worklist = (await requester.get("/worklist")).json<{
    items: { assignee?: { id: string } }[];
  }>();
  assert.equal(worklist.items[0]?.assignee?.id, user.id);
});

test("registry checks required schema and explicitly retried failures preserve historical attempts", async (t) => {
  let calls = 0;
  const handler: ServiceHandler = {
    ...ports,
    invoke(input) {
      ++calls;
      if (calls === 1) throw new Error("Hidden handler details");
      if (calls === 2) return { receipt: { kind: "boolean", value: false } };
      assert.equal(input.amount?.value, "9007199254740993.01");
      return { receipt: { kind: "string", value: "accepted" } };
    },
  };
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
    serviceHandlers: handlers(handler),
  });
  t.onTestFinished(() => app.close());
  const admin = client(app, await login(app, "admin"));
  const requester = client(app, await login(app, "requester"));
  const unrelated = client(app, await login(app, "reviewer"));
  const originalAdmin = (await admin.get("/profile")).json<{
    user: { id: string; displayName: string };
  }>().user;
  const capabilities = (await admin.get("/capabilities")).json<{
    features: { id: string; status: string }[];
  }>();
  assert.equal(
    capabilities.features.find(({ id }) => id === "service-task")?.status,
    "supported",
  );
  const mismatch = await admin.xml(
    "/model-validations",
    model().replace('name="receipt"', 'name="unexpected"'),
  );
  assert.ok(
    mismatch
      .json<{ diagnostics: { code: string }[] }>()
      .diagnostics.some(
        ({ code }) => code === "service-handler-contract-mismatch",
      ),
  );
  const modelId = await deploy(admin);
  const waiting = await started(requester, modelId, {});
  assert.deepEqual(
    (await requester.get(`/instances/${waiting}`)).json<Instance>()
      .serviceTasks,
    [],
  );
  assert.equal(calls, 0);
  const instanceId = await started(requester, modelId, {
    amount: "9007199254740993.01",
  });
  const failed = await withState(requester, instanceId, "failed");
  const path = `/service-tasks/${failed.id}`;
  const attempt = failed.attempts[0];
  assert.ok(attempt);
  const detail = await requester.get(`${path}/attempts/${attempt.id}`);
  assert.equal(detail.statusCode, 200, detail.payload);
  assert.ok(!detail.payload.includes("Hidden handler details"));
  assert.ok(!detail.payload.includes("capturedVersion"));
  assert.deepEqual(detail.json<Attempt>().inputs, {
    amount: "9007199254740993.01",
  });
  assert.equal(detail.json<Attempt>().result, undefined);
  assert.equal(
    (await unrelated.get(`${path}/attempts/${attempt.id}`)).statusCode,
    404,
  );
  assert.ok(
    detail
      .json<Attempt>()
      .diagnostics.some(({ code }) => code === "service-handler-failed"),
  );
  assert.equal((await requester.post(`${path}/attempts`)).statusCode, 403);
  assert.equal(calls, 1);

  const retry = await admin.post(`${path}/attempts`);
  assert.equal(retry.statusCode, 201, retry.payload);
  assert.ok(
    retry
      .json<Attempt>()
      .diagnostics.some(({ code }) => code === "external-effect-possible"),
  );
  assert.equal(
    retry.headers.location,
    `/api/v1${path}/attempts/${retry.json<Attempt>().id}`,
  );
  assert.deepEqual(retry.json<Attempt>().requestedBy, {
    id: originalAdmin.id,
    displayName: originalAdmin.displayName,
  });
  const rename = await admin.patch(`/users/${originalAdmin.id}`, {
    displayName: "Later service administrator",
  });
  assert.equal(rename.statusCode, 200, rename.payload);
  const invalid = await withState(requester, instanceId, "failed");
  const invalidId = invalid.attempts[1]?.id;
  assert.ok(invalidId);
  assert.ok(
    (await requester.get(`${path}/attempts/${invalidId}`))
      .json<Attempt>()
      .diagnostics.some(({ code }) => code === "invalid-service-result"),
  );
  const instance = (
    await requester.get(`/instances/${instanceId}`)
  ).json<Instance>();
  assert.equal(instance.status, "active");
  assert.equal(instance.issues[0]?.serviceExecutionId, failed.id);
  assert.equal((await admin.post(`${path}/attempts`)).statusCode, 201);
  const completed = await withState(requester, instanceId, "completed");
  const completedId = completed.attempts.at(-1)?.id;
  assert.ok(completedId);
  const committed = (
    await requester.get(`${path}/attempts/${completedId}`)
  ).json<Attempt>();
  assert.deepEqual(committed.result, { receipt: "accepted" });
  assert.deepEqual(committed.inputs, { amount: "9007199254740993.01" });
  assert.deepEqual(committed.requestedBy, {
    id: originalAdmin.id,
    displayName: "Later service administrator",
  });
  const historicalRetry = (
    await requester.get(`${path}/attempts/${retry.json<Attempt>().id}`)
  ).json<Attempt>();
  assert.deepEqual(historicalRetry.requestedBy, {
    id: originalAdmin.id,
    displayName: originalAdmin.displayName,
  });
  assert.equal(historicalRetry.result, undefined);
  assert.deepEqual(
    (await requester.get(`/instances/${instanceId}`)).json<Instance>().data,
    { amount: "9007199254740993.01", receipt: "accepted" },
  );
  assert.equal((await admin.post(`${path}/attempts`)).statusCode, 409);
  assert.equal(calls, 3);
});

test("an asynchronous result does not commit when a parallel user task changes the captured data", async (t) => {
  const blocked = Promise.withResolvers<void>();
  let calls = 0;
  const handler = defineServiceHandler(ports, async ({ amount }) => {
    ++calls;
    if (calls === 1) await blocked.promise;
    return { receipt: { kind: "string", value: amount.value } };
  });
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
    serviceHandlers: handlers(handler),
  });
  t.onTestFinished(() => app.close());
  const admin = client(app, await login(app, "admin"));
  const requester = client(app, await login(app, "requester"));
  const reviewer = client(app, await login(app, "reviewer"));
  const instanceId = await started(
    requester,
    await deploy(admin, model(true)),
    { amount: "1" },
  );
  const running = await withState(requester, instanceId, "running");
  const path = `/service-tasks/${running.id}`;
  assert.equal((await admin.post(`${path}/attempts`)).statusCode, 409);
  assert.equal(calls, 1);

  const work = (await reviewer.get("/worklist")).json<{
    items: { id: string }[];
  }>();
  const user = work.items[0];
  assert.ok(user);
  assert.equal(
    (await reviewer.post(`/tasks/${user.id}/claim`)).statusCode,
    200,
  );
  const detail = (await reviewer.get(`/tasks/${user.id}`)).json<{
    currentAttempt: { id: string };
  }>();
  const complete = await reviewer.post(`/tasks/${user.id}/complete`, {
    attemptId: detail.currentAttempt.id,
    result: { changedAmount: "2" },
  });
  assert.equal(complete.statusCode, 200, complete.payload);
  blocked.resolve();
  const conflicted = await withState(requester, instanceId, "conflict");
  const oldId = conflicted.attempts[0]?.id;
  assert.ok(oldId);
  const attempt = (
    await requester.get(`${path}/attempts/${oldId}`)
  ).json<Attempt>();
  assert.deepEqual(attempt.inputs, { amount: "1" });
  assert.equal(attempt.result, undefined);
  const unchanged = (
    await requester.get(`/instances/${instanceId}`)
  ).json<Instance>();
  assert.equal(unchanged.status, "active");
  assert.deepEqual(unchanged.data, { amount: "2" });
  assert.equal(calls, 1);

  const retry = await admin.post(`${path}/attempts`);
  assert.equal(retry.statusCode, 201, retry.payload);
  assert.deepEqual(retry.json<Attempt>().inputs, { amount: "2" });
  await withState(requester, instanceId, "completed");
  const completed = (
    await requester.get(`/instances/${instanceId}`)
  ).json<Instance>();
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.data, { amount: "2", receipt: "2" });
  assert.equal(calls, 2);
});

durableStorageSuite("Service dispatch across shutdown", (storage) => {
  test("pending work starts again while interrupted calls require an explicit retry", async (t) => {
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const late = Promise.withResolvers<void>();
    let shuttingDown = false;
    let released = 0;
    const handler = defineServiceHandler(ports, async ({ amount }) => {
      calls.push(amount.value);
      if (!shuttingDown) {
        await gate.promise;
        released++;
        if (released === 4) late.resolve();
      }
      return { receipt: { kind: "string", value: amount.value } };
    });
    const options = {
      storage: await storage(t),
      serviceHandlers: handlers(handler),
    };
    const app = await createServer(options);
    t.onTestFinished(async () => {
      gate.resolve();
      await app.close();
    });
    const first = client(app, await login(app, "admin"));
    const modelId = await deploy(first);
    const running = [];
    for (const amount of ["1", "2", "3", "4"]) {
      const id = await started(first, modelId, { amount });
      running.push({ id, execution: await withState(first, id, "running") });
    }
    const pending = await started(first, modelId, { amount: "5" });
    await withState(first, pending, "waiting");
    assert.deepEqual(calls, ["1", "2", "3", "4"]);
    await app.close();

    shuttingDown = true;
    const restarted = await createServer(options);
    t.onTestFinished(() => restarted.close());
    const admin = client(restarted, await login(restarted, "admin"));
    await withState(admin, pending, "completed");
    for (const { id, execution } of running) {
      const unknown = await withState(admin, id, "unknown");
      assert.equal(unknown.id, execution.id);
      assert.equal(unknown.attempts.length, 1);
    }
    assert.deepEqual(calls, ["1", "2", "3", "4", "5"]);

    gate.resolve();
    await late.promise;
    const [target] = running;
    assert.ok(target);
    const executionPath = `/service-tasks/${target.execution.id}`;
    const oldAttempt = target.execution.attempts[0];
    assert.ok(oldAttempt);
    const before = await admin.get(
      `${executionPath}/attempts/${oldAttempt.id}`,
    );
    assert.equal(before.statusCode, 200, before.payload);
    assert.equal(before.json<Attempt>().state, "unknown");
    assert.equal(before.json<Attempt>().result, undefined);

    const retry = await admin.post(`${executionPath}/attempts`);
    assert.equal(retry.statusCode, 201, retry.payload);
    const completed = await withState(admin, target.id, "completed");
    assert.equal(completed.attempts.length, 2);
    assert.notEqual(completed.attempts.at(-1)?.id, oldAttempt.id);
    const after = await admin.get(`${executionPath}/attempts/${oldAttempt.id}`);
    assert.deepEqual(after.json<Attempt>(), before.json<Attempt>());
    assert.deepEqual(calls, ["1", "2", "3", "4", "5", "1"]);
  });
});
