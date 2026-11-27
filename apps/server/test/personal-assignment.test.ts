import assert from "node:assert/strict";
import { type TestContext, test } from "vitest";
import { createServer } from "../src/index.ts";
import {
  orderApprovalXml,
  signedClient,
} from "../test-support/worklist-client.ts";

const EXPRESSION_LANGUAGE =
  "https://tokenjanitor.github.io/getriebe/languages/expression/v1";

function model(withRole: boolean, alternate = false): string {
  const expression = alternate
    ? '<expression xsi:type="bpmn:tFormalExpression">recipient</expression>'
    : "<formalExpression>recipient</formalExpression>";
  let xml = orderApprovalXml
    .replace(
      "xmlns:xs=",
      `xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" expressionLanguage="${EXPRESSION_LANGUAGE}" xmlns:xs=`,
    )
    .replace(
      '<itemDefinition id="AmountType"',
      '<itemDefinition id="PersonId" structureRef="xs:string"/><itemDefinition id="AmountType"',
    )
    .replace(
      '<dataObject id="amount"',
      '<dataObject id="recipient" itemSubjectRef="PersonId"/><dataObject id="amount"',
    )
    .replace(
      '<userTask id="review">',
      `<userTask id="review"><humanPerformer><resourceAssignmentExpression>${expression}</resourceAssignmentExpression></humanPerformer>`,
    );
  if (!withRole)
    xml = xml.replace(
      '<potentialOwner id="reviewOwner"><resourceRef>reviewer</resourceRef></potentialOwner>',
      "",
    );
  return xml;
}

function followupModel(): string {
  return orderApprovalXml
    .replace(
      "xmlns:xs=",
      `expressionLanguage="${EXPRESSION_LANGUAGE}" xmlns:xs=`,
    )
    .replace(
      '<itemDefinition id="AmountType"',
      '<itemDefinition id="PersonId" structureRef="xs:string"/><itemDefinition id="AmountType"',
    )
    .replace(
      '<dataObject id="amount"',
      '<dataObject id="recipient" itemSubjectRef="PersonId"/><dataObject id="amount"',
    )
    .replace(
      '<dataOutput id="outputApproved"',
      '<dataOutput id="recipientOut" name="recipient" itemSubjectRef="PersonId"/><dataOutput id="outputApproved"',
    )
    .replace(
      "<outputSet><dataOutputRefs>outputApproved</dataOutputRefs></outputSet>",
      "<outputSet><dataOutputRefs>recipientOut</dataOutputRefs><dataOutputRefs>outputApproved</dataOutputRefs></outputSet>",
    )
    .replace(
      "</userTask>",
      '<dataOutputAssociation><sourceRef>recipientOut</sourceRef><targetRef>recipient</targetRef></dataOutputAssociation></userTask><userTask id="followup"><humanPerformer><resourceAssignmentExpression><formalExpression>recipient</formalExpression></resourceAssignmentExpression></humanPerformer></userTask>',
    )
    .replace(
      '<sequenceFlow id="exit" sourceRef="review" targetRef="done"/>',
      '<sequenceFlow id="exit" sourceRef="review" targetRef="followup"/><sequenceFlow id="finish" sourceRef="followup" targetRef="done"/>',
    );
}

interface Task {
  readonly id: string;
  readonly assignee?: { readonly id: string };
  readonly actions: readonly string[];
  readonly currentAttempt: { readonly id: string };
}

test("a task directly resolves an account without a modeled role and never exposes it to another role member", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const { user } = (await requester("GET", "/profile")).json<{
    user: { id: string };
  }>();
  const deployment = await admin("POST", "/deployments", model(false, true));
  assert.equal(deployment.statusCode, 201, deployment.payload);
  const { modelId } = deployment.json<{ modelId: string }>();
  const start = await requester("POST", `/models/${modelId}/instances`, {
    data: { amount: "42", recipient: user.id },
  });
  assert.equal(start.statusCode, 201, start.payload);
  const { id: instanceId } = start.json<{ id: string }>();
  const list = (await requester("GET", "/worklist")).json<{ items: Task[] }>();
  const task = list.items[0];
  assert.ok(task);
  assert.equal(task.assignee?.id, user.id);
  assert.deepEqual(task.actions, ["complete"]);
  assert.deepEqual((await reviewer("GET", "/worklist")).json().items, []);
  assert.equal(
    (await reviewer("GET", `/instances/${instanceId}`)).statusCode,
    404,
  );
  assert.equal((await reviewer("GET", `/tasks/${task.id}`)).statusCode, 404);
  assert.equal(
    (await admin("POST", `/tasks/${task.id}/release`)).statusCode,
    403,
  );
  const detail = (await requester("GET", `/tasks/${task.id}`)).json<Task>();
  assert.equal(
    (
      await requester("POST", `/tasks/${task.id}/complete`, {
        attemptId: detail.currentAttempt.id,
        result: { approved: true },
      })
    ).statusCode,
    200,
  );
});

test("personal assignment may require a role; missing and unknown accounts reject start atomically", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const { user } = (await requester("GET", "/profile")).json<{
    user: { id: string };
  }>();
  const deployment = await admin("POST", "/deployments", model(true));
  assert.equal(deployment.statusCode, 201, deployment.payload);
  const { modelId } = deployment.json<{ modelId: string }>();
  for (const recipient of [undefined, "", "unknown"]) {
    const start = await requester("POST", `/models/${modelId}/instances`, {
      data: { amount: "42", ...(recipient === undefined ? {} : { recipient }) },
    });
    assert.equal(start.statusCode, 422, start.payload);
    assert.match(start.payload, /invalid-task-recipient/);
  }
  assert.deepEqual((await requester("GET", "/instances")).json().items, []);
  const start = await requester("POST", `/models/${modelId}/instances`, {
    data: { amount: "42", recipient: user.id },
  });
  assert.equal(start.statusCode, 201, start.payload);
  assert.deepEqual((await requester("GET", "/worklist")).json().items, []);
  assert.deepEqual((await reviewer("GET", "/worklist")).json().items, []);
  assert.equal(
    (
      await admin("PUT", `/users/${user.id}/roles`, {
        roles: ["requester", "reviewer"],
      })
    ).statusCode,
    200,
  );
  const assigned = (await requester("GET", "/worklist")).json<{
    items: Task[];
  }>().items[0];
  assert.equal(assigned?.assignee?.id, user.id);
  assert.deepEqual(assigned?.actions, ["complete"]);
});

test("a task can be personally assigned to a different account than the process starter", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const reviewer = await signedClient(app, "reviewer");
  const { user } = (await reviewer("GET", "/profile")).json<{
    user: { id: string };
  }>();
  const deployment = await admin("POST", "/deployments", model(true));
  assert.equal(deployment.statusCode, 201, deployment.payload);
  const { modelId } = deployment.json<{ modelId: string }>();
  const started = await admin("POST", `/models/${modelId}/instances`, {
    data: { amount: "12", recipient: user.id },
  });
  assert.equal(started.statusCode, 201, started.payload);
  const task = (await reviewer("GET", "/worklist")).json<{ items: Task[] }>()
    .items[0];
  assert.equal(task?.assignee?.id, user.id);
  assert.deepEqual(task?.actions, ["complete"]);
  assert.ok(task);
  const detail = (await reviewer("GET", `/tasks/${task.id}`)).json<Task>();
  const result = {
    attemptId: detail.currentAttempt.id,
    result: { approved: true },
  };
  assert.equal(
    (await admin("POST", `/tasks/${task.id}/complete`, result)).statusCode,
    403,
  );
  assert.equal(
    (await reviewer("POST", `/tasks/${task.id}/complete`, result)).statusCode,
    200,
  );
});

const personalRacePostgresUrl =
  process.env.GETRIEBE_TEST_PERSONAL_RACE_POSTGRES_URL;
test.skipIf(personalRacePostgresUrl === undefined)(
  "PostgreSQL: competing completions of a personal task accept at most one result",
  async (t) => {
    const app = await createServer({
      storage: {
        kind: "postgres",
        connectionString: personalRacePostgresUrl ?? "",
      },
    });
    t.onTestFinished(() => app.close());
    const admin = await signedClient(app, "admin");
    const requester = await signedClient(app, "requester");
    const { user } = (await requester("GET", "/profile")).json<{
      user: { id: string };
    }>();
    const deployment = await admin("POST", "/deployments", model(false));
    assert.equal(deployment.statusCode, 201, deployment.payload);
    const { modelId } = deployment.json<{ modelId: string }>();
    const started = await requester("POST", `/models/${modelId}/instances`, {
      data: { amount: "42", recipient: user.id },
    });
    assert.equal(started.statusCode, 201, started.payload);
    const task = (await requester("GET", "/worklist")).json<{ items: Task[] }>()
      .items[0];
    assert.ok(task);
    const detail = (await requester("GET", `/tasks/${task.id}`)).json<Task>();
    const result = {
      attemptId: detail.currentAttempt.id,
      result: { approved: true },
    };
    const completions = await Promise.all([
      requester("POST", `/tasks/${task.id}/complete`, result),
      requester("POST", `/tasks/${task.id}/complete`, result),
    ]);
    assert.deepEqual(
      completions.map((response) => response.statusCode).sort(),
      [200, 409],
    );
  },
);

async function failedTransition(
  t: TestContext,
  storage:
    | { kind: "sqlite"; path: string }
    | { kind: "postgres"; connectionString: string },
): Promise<void> {
  const app = await createServer({ storage });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const { user } = (await requester("GET", "/profile")).json<{
    user: { id: string };
  }>();
  const deployment = await admin("POST", "/deployments", followupModel());
  assert.equal(deployment.statusCode, 201, deployment.payload);
  const { modelId } = deployment.json<{ modelId: string }>();
  const start = await requester("POST", `/models/${modelId}/instances`, {
    data: { amount: "42" },
  });
  assert.equal(start.statusCode, 201, start.payload);
  const { id: instanceId } = start.json<{ id: string }>();
  const initial = (await reviewer("GET", "/worklist")).json<{ items: Task[] }>()
    .items[0];
  assert.ok(initial);
  assert.equal(
    (await reviewer("POST", `/tasks/${initial.id}/claim`)).statusCode,
    200,
  );
  const task = (await reviewer("GET", `/tasks/${initial.id}`)).json<Task>();
  const complete = (recipient: string) =>
    reviewer("POST", `/tasks/${task.id}/complete`, {
      attemptId: task.currentAttempt.id,
      result: { approved: true, recipient },
    });
  for (let i = 0; i < 2; i++) {
    const failed = await complete("unknown");
    assert.equal(failed.statusCode, 422, failed.payload);
    const instance = (await admin("GET", `/instances/${instanceId}`)).json<{
      issues: {
        type: string;
        taskId?: string;
        bpmnElementId?: string;
        lastOccurredAt?: string;
      }[];
      data: Record<string, unknown>;
    }>();
    assert.equal(instance.issues.length, 1);
    assert.match(instance.issues[0]?.type ?? "", /invalid-task-recipient/);
    assert.equal(instance.issues[0]?.taskId, task.id);
    assert.equal(instance.issues[0]?.bpmnElementId, "followup");
    assert.ok(instance.issues[0]?.lastOccurredAt);
    assert.equal(instance.data.recipient, undefined);
    assert.equal((await reviewer("GET", `/tasks/${task.id}`)).statusCode, 200);
  }
  const succeeded = await complete(user.id);
  assert.equal(succeeded.statusCode, 200, succeeded.payload);
  const after = (await admin("GET", `/instances/${instanceId}`)).json<{
    issues: unknown[];
  }>();
  assert.deepEqual(after.issues, []);
  const followup = (await requester("GET", "/worklist")).json<{
    items: Task[];
  }>().items[0];
  assert.equal(followup?.assignee?.id, user.id);
  assert.deepEqual(followup?.actions, ["complete"]);
}

test("SQLite: a failed transition commits one persistent problem without consuming the triggering task", (t) =>
  failedTransition(t, { kind: "sqlite", path: ":memory:" }));

const personalPostgresUrl =
  process.env.GETRIEBE_TEST_PERSONAL_ASSIGNMENT_POSTGRES_URL;
test.skipIf(personalPostgresUrl === undefined)(
  "PostgreSQL: a failed transition commits one persistent problem without consuming the triggering task",
  (t) =>
    failedTransition(t, {
      kind: "postgres",
      connectionString: personalPostgresUrl ?? "",
    }),
);

test("a personal task keeps its activation-time account when parallel work changes the source field", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = await signedClient(app, "admin");
  const requester = await signedClient(app, "requester");
  const reviewer = await signedClient(app, "reviewer");
  const { user } = (await requester("GET", "/profile")).json<{
    user: { id: string };
  }>();
  const xml = `<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xs="http://www.w3.org/2001/XMLSchema" expressionLanguage="${EXPRESSION_LANGUAGE}" targetNamespace="urn:freeze">
    <itemDefinition id="Text" structureRef="xs:string"/><resource id="reviewer"/>
    <process id="freeze" isExecutable="true"><dataObject id="recipient" itemSubjectRef="Text"/>
      <startEvent id="start"/><parallelGateway id="split"/><parallelGateway id="join"/><endEvent id="end"/>
      <userTask id="personal"><humanPerformer><resourceAssignmentExpression><formalExpression>recipient</formalExpression></resourceAssignmentExpression></humanPerformer></userTask>
      <userTask id="edit"><potentialOwner><resourceRef>reviewer</resourceRef></potentialOwner><ioSpecification><dataOutput id="out" name="recipient" itemSubjectRef="Text"/><inputSet/><outputSet><dataOutputRefs>out</dataOutputRefs></outputSet></ioSpecification><dataOutputAssociation><sourceRef>out</sourceRef><targetRef>recipient</targetRef></dataOutputAssociation></userTask>
      <sequenceFlow id="a" sourceRef="start" targetRef="split"/><sequenceFlow id="b" sourceRef="split" targetRef="personal"/><sequenceFlow id="c" sourceRef="split" targetRef="edit"/><sequenceFlow id="d" sourceRef="personal" targetRef="join"/><sequenceFlow id="e" sourceRef="edit" targetRef="join"/><sequenceFlow id="f" sourceRef="join" targetRef="end"/>
    </process></definitions>`;
  const deployment = await admin("POST", "/deployments", xml);
  assert.equal(deployment.statusCode, 201, deployment.payload);
  const { modelId } = deployment.json<{ modelId: string }>();
  const start = await requester("POST", `/models/${modelId}/instances`, {
    data: { recipient: user.id },
  });
  assert.equal(start.statusCode, 201, start.payload);
  const personal = (await requester("GET", "/worklist")).json<{
    items: Task[];
  }>().items[0];
  const edit = (await reviewer("GET", "/worklist")).json<{ items: Task[] }>()
    .items[0];
  assert.ok(personal);
  assert.ok(edit);
  assert.equal(personal.assignee?.id, user.id);
  assert.equal(
    (await reviewer("POST", `/tasks/${edit.id}/claim`)).statusCode,
    200,
  );
  const editDetail = (await reviewer("GET", `/tasks/${edit.id}`)).json<Task>();
  const changed = await reviewer("POST", `/tasks/${edit.id}/complete`, {
    attemptId: editDetail.currentAttempt.id,
    result: { recipient: "unknown" },
  });
  assert.equal(changed.statusCode, 200, changed.payload);
  const stillAssigned = (
    await requester("GET", `/tasks/${personal.id}`)
  ).json<Task>();
  assert.equal(stillAssigned.assignee?.id, user.id);
  assert.deepEqual(stillAssigned.actions, ["complete"]);
  assert.equal(
    (
      await requester("POST", `/tasks/${personal.id}/complete`, {
        attemptId: stillAssigned.currentAttempt.id,
        result: {},
      })
    ).statusCode,
    200,
  );
});
