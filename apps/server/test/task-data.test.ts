import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { BPMN_NAMESPACE } from "@getriebe/bpmn";
import { createServer, type StorageOptions } from "../src/index.ts";
import { signedClient } from "../test-support/worklist-client.ts";

type Data = Readonly<Record<string, string | boolean>>;
interface Attempt {
  readonly id: string;
  readonly taskId: string;
  readonly versionId: string;
  readonly state: "current" | "superseded" | "completed";
  readonly inputs: Data;
  readonly result?: Data;
  readonly resultSchema: {
    readonly required: readonly string[];
  };
}
interface Task {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly state: "open" | "completed";
  readonly assignee?: { readonly id: string };
}
interface TaskDetail extends Task {
  readonly currentAttempt: Attempt;
}
interface Instance {
  readonly status: "active" | "completed";
  readonly data: Data;
}

const initial = "9007199254740993";
const results = ["9007199254740994", "9007199254740995"] as const;
const reviewed = "9007199254740996";

function adjustment(id: "adjustA" | "adjustB"): string {
  return `<userTask id="${id}">
    <potentialOwner id="${id}Owner"><resourceRef>reviewer</resourceRef></potentialOwner>
    <ioSpecification>
      <dataInput id="${id}Amount" name="amountToReview" itemSubjectRef="AmountType"/>
      <dataOutput id="${id}Price" name="revisedAmount" itemSubjectRef="AmountType"/>
      <inputSet><dataInputRefs>${id}Amount</dataInputRefs></inputSet>
      <outputSet><dataOutputRefs>${id}Price</dataOutputRefs></outputSet>
    </ioSpecification>
    <dataInputAssociation><sourceRef>amount</sourceRef><targetRef>${id}Amount</targetRef></dataInputAssociation>
    <dataOutputAssociation><sourceRef>${id}Price</sourceRef><targetRef>amount</targetRef></dataOutputAssociation>
  </userTask>`;
}

function adjustmentModel(): string {
  const edges = [
    ["begin", "split"],
    ["split", "adjustA"],
    ["split", "adjustB"],
    ["adjustA", "join"],
    ["adjustB", "join"],
    ["join", "confirm"],
    ["confirm", "done"],
  ] as const;
  const flows = edges
    .map(
      ([from, to], index) =>
        `<sequenceFlow id="flow${index}" sourceRef="${from}" targetRef="${to}"/>`,
    )
    .join("");

  return `<definitions xmlns="${BPMN_NAMESPACE}" xmlns:xs="http://www.w3.org/2001/XMLSchema"
    targetNamespace="urn:adjustment:${randomUUID()}">
    <itemDefinition id="AmountType" structureRef="xs:long"/>
    <resource id="reviewer"/>
    <process id="parallel-adjustments" isExecutable="true">
      <dataObject id="amount" itemSubjectRef="AmountType"/>
      <startEvent id="begin"/><endEvent id="done"/>
      <parallelGateway id="split"/><parallelGateway id="join"/>
      ${adjustment("adjustA")}${adjustment("adjustB")}
      <userTask id="confirm"><potentialOwner id="confirmOwner"><resourceRef>reviewer</resourceRef></potentialOwner></userTask>
      ${flows}
    </process>
  </definitions>`;
}

async function completeWithConflict(storage: StorageOptions): Promise<void> {
  const app = await createServer({ storage });
  try {
    const admin = await signedClient(app, "admin");
    const requester = await signedClient(app, "requester");
    const reviewer = await signedClient(app, "reviewer");
    const deploy = await admin("POST", "/deployments", adjustmentModel());
    assert.equal(deploy.statusCode, 201, deploy.payload);
    const { modelId, versionId } = deploy.json<{
      modelId: string;
      versionId: string;
    }>();
    const started = await requester("POST", `/models/${modelId}/instances`, {
      versionId,
      data: { amount: initial },
    });
    assert.equal(started.statusCode, 201, started.payload);
    const { id: instanceId } = started.json<{ id: string }>();

    const instancePath = `/instances/${instanceId}`;
    const worklist = async () => {
      const response = await reviewer(
        "GET",
        `/worklist?instanceId=${instanceId}`,
      );
      assert.equal(response.statusCode, 200, response.payload);
      return response.json<{ items: Task[] }>().items;
    };
    const instance = async () => {
      const response = await requester("GET", instancePath);
      assert.equal(response.statusCode, 200, response.payload);
      return response.json<Instance>();
    };

    const tasks = await worklist();
    const first = tasks.find(
      ({ bpmnElementId }) => bpmnElementId === "adjustA",
    );
    const second = tasks.find(
      ({ bpmnElementId }) => bpmnElementId === "adjustB",
    );
    assert.ok(first);
    assert.ok(second);
    assert.equal(tasks.length, 2);
    const leftClaim = await reviewer("POST", `/tasks/${first.id}/claim`);
    const rightClaim = await reviewer("POST", `/tasks/${second.id}/claim`);
    assert.equal(leftClaim.statusCode, 200, leftClaim.payload);
    assert.equal(rightClaim.statusCode, 200, rightClaim.payload);

    const left = leftClaim.json<TaskDetail>();
    const right = rightClaim.json<TaskDetail>();
    for (const task of [left, right]) {
      assert.ok(task.assignee);
      assert.deepEqual(task.currentAttempt.inputs, { amountToReview: initial });
    }
    const earlyRetry = await reviewer("POST", `/tasks/${left.id}/attempts`);
    assert.equal(earlyRetry.statusCode, 409, earlyRetry.payload);

    const complete = (taskId: string, attemptId: string, result: Data) =>
      reviewer("POST", `/tasks/${taskId}/complete`, { attemptId, result });
    const [leftDone, rightDone] = await Promise.all([
      complete(left.id, left.currentAttempt.id, { revisedAmount: results[0] }),
      complete(right.id, right.currentAttempt.id, {
        revisedAmount: results[1],
      }),
    ]);
    assert.deepEqual(
      [leftDone.statusCode, rightDone.statusCode].sort(),
      [200, 409],
      `left response: ${leftDone.payload}\nright response: ${rightDone.payload}`,
    );

    const leftWon = leftDone.statusCode === 200;
    const accepted = leftWon ? results[0] : results[1];
    const conflict = leftWon ? rightDone : leftDone;
    const winningTask = leftWon ? left : right;
    const blockedTask = leftWon ? right : left;
    const old = blockedTask.currentAttempt;
    const taskPath = `/tasks/${blockedTask.id}`;

    assert.match(
      conflict.headers["content-type"] ?? "",
      /^application\/problem\+json/u,
    );
    const problem = conflict.json<{
      type: string;
      taskId: string;
      attemptId: string;
    }>();
    assert.match(problem.type, /\/data-conflict$/u);
    assert.equal(problem.taskId, blockedTask.id);
    assert.equal(problem.attemptId, old.id);
    assert.deepEqual((await instance()).data, { amount: accepted });
    assert.equal((await instance()).status, "active");
    assert.deepEqual(
      (await worklist()).map(({ id, bpmnElementId }) => [id, bpmnElementId]),
      [[blockedTask.id, blockedTask.bpmnElementId]],
    );

    const detail = (await reviewer("GET", taskPath)).json<TaskDetail>();
    assert.equal(detail.state, "open");
    assert.deepEqual(detail.assignee, blockedTask.assignee);
    assert.equal(detail.currentAttempt.id, old.id);
    assert.deepEqual(detail.currentAttempt.inputs, { amountToReview: initial });

    const retry = await reviewer("POST", `${taskPath}/attempts`);
    assert.equal(retry.statusCode, 201, retry.payload);
    const fresh = retry.json<Attempt>();
    assert.notEqual(fresh.id, old.id);
    assert.equal(
      retry.headers.location,
      `/api/v1${taskPath}/attempts/${fresh.id}`,
    );
    assert.equal(fresh.taskId, blockedTask.id);
    assert.equal(fresh.versionId, versionId);
    assert.equal(fresh.state, "current");
    assert.deepEqual(fresh.inputs, { amountToReview: accepted });
    assert.deepEqual(fresh.resultSchema.required, ["revisedAmount"]);

    const history = async (attemptId: string) => {
      const response = await reviewer(
        "GET",
        `${taskPath}/attempts/${attemptId}`,
      );
      assert.equal(response.statusCode, 200, response.payload);
      return response.json<Attempt>();
    };
    const previous = await history(old.id);
    assert.equal(previous.state, "superseded");
    assert.deepEqual(previous.inputs, { amountToReview: initial });
    assert.equal(previous.result, undefined);
    assert.equal(
      (await complete(blockedTask.id, old.id, { revisedAmount: "0" }))
        .statusCode,
      409,
    );

    const retried = await complete(blockedTask.id, fresh.id, {
      revisedAmount: reviewed,
    });
    assert.equal(retried.statusCode, 200, retried.payload);
    assert.equal(retried.json<Task>().state, "completed");
    assert.deepEqual(await history(old.id), previous);
    const finished = await history(fresh.id);
    assert.equal(finished.state, "completed");
    assert.deepEqual(finished.inputs, { amountToReview: accepted });
    assert.deepEqual(finished.result, { revisedAmount: reviewed });
    const originalWinner = await reviewer(
      "GET",
      `/tasks/${winningTask.id}/attempts/${winningTask.currentAttempt.id}`,
    );
    assert.equal(originalWinner.statusCode, 200, originalWinner.payload);
    const winningAttempt = originalWinner.json<Attempt>();
    assert.deepEqual(winningAttempt.inputs, { amountToReview: initial });
    assert.deepEqual(winningAttempt.result, { revisedAmount: accepted });
    assert.deepEqual((await instance()).data, { amount: reviewed });

    const next = await worklist();
    assert.deepEqual(
      next.map(({ bpmnElementId }) => bpmnElementId),
      ["confirm"],
    );
    const confirmation = next[0];
    assert.ok(confirmation);
    const claim = await reviewer("POST", `/tasks/${confirmation.id}/claim`);
    assert.equal(claim.statusCode, 200, claim.payload);
    const done = await complete(
      confirmation.id,
      claim.json<TaskDetail>().currentAttempt.id,
      {},
    );
    assert.equal(done.statusCode, 200, done.payload);
    assert.deepEqual(
      await instance().then(({ status, data }) => ({ status, data })),
      { status: "completed", data: { amount: reviewed } },
    );
  } finally {
    await app.close();
  }
}

test("SQLite detects stale Task data and preserves the attempt through an explicit retry", () =>
  completeWithConflict({ kind: "sqlite", path: ":memory:" }));

const postgresUrl = process.env.GETRIEBE_TEST_TASK_DATA_POSTGRES_URL;
test("PostgreSQL detects stale Task data and preserves the attempt through an explicit retry", {
  skip:
    postgresUrl === undefined
      ? "Set the URL of a disposable PostgreSQL test database"
      : false,
}, async () => {
  if (postgresUrl !== undefined)
    await completeWithConflict({
      kind: "postgres",
      connectionString: postgresUrl,
    });
});
