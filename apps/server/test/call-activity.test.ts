import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeProcessData } from "@getriebe/process-values";
import { splitCalledElementId } from "@getriebe/workflow";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { test, vi } from "vitest";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { compileVersion } from "../src/instances/execution.ts";
import type {
  CallEvent,
  ModeledErrorEvent,
} from "../src/instances/repository.ts";
import { processTimer } from "../src/instances/timer-worker.ts";
import { getModelVersion } from "../src/models/versions.ts";
import { defineEffectServiceHandler } from "../src/services/handlers.ts";
import { createServer, listen, openStorage } from "./fixture.ts";

const caller = readFileSync(
  new URL("../examples/call-request.bpmn", import.meta.url),
  "utf8",
);
const target = readFileSync(
  new URL("../examples/call-review.bpmn", import.meta.url),
  "utf8",
);
const namespace = "urn:getriebe:call-example:review";
const errorCaller = readFileSync(
  new URL("../examples/call-error-request.bpmn", import.meta.url),
  "utf8",
);
const errorTarget = readFileSync(
  new URL("../examples/call-error-review.bpmn", import.meta.url),
  "utf8",
);

const middleNamespace = "urn:getriebe:call-example:middle";
const middleModel = caller
  .replace("urn:getriebe:call-example:request", middleNamespace)
  .replace(
    / {4}<bpmn:property id="requestAmount"[^>]*>\n {4}<bpmn:property id="requestApproved"[^>]*>/,
    `    <bpmn:ioSpecification>
      <bpmn:dataInput id="requestAmount" name="amount" itemSubjectRef="AmountType" />
      <bpmn:dataOutput id="requestApproved" name="approved" itemSubjectRef="ApprovalType" />
      <bpmn:inputSet><bpmn:dataInputRefs>requestAmount</bpmn:dataInputRefs></bpmn:inputSet>
      <bpmn:outputSet><bpmn:dataOutputRefs>requestApproved</bpmn:dataOutputRefs></bpmn:outputSet>
    </bpmn:ioSpecification>`,
  );
const nestedCaller = caller
  .replaceAll(namespace, middleNamespace)
  .replace("call-review.bpmn", "call-middle.bpmn");

async function finish(actor: HttpClient, taskId: string, result: object) {
  const attempt = await claim(actor, taskId);
  return json(
    await actor("POST", `/tasks/${taskId}/complete`, {
      attemptId: attempt.id,
      result,
    }),
  );
}

function withExpressions(xml: string) {
  return xml.replace(
    "<bpmn:definitions ",
    '<bpmn:definitions expressionLanguage="https://tokenjanitor.github.io/getriebe/languages/expression/v1" ',
  );
}

function deadline(xml: string) {
  return withExpressions(xml).replace(
    "</bpmn:callActivity>",
    `</bpmn:callActivity>
    <bpmn:boundaryEvent id="Cancel" attachedToRef="CallReview">
      <bpmn:timerEventDefinition><bpmn:timeDuration>"P1D"</bpmn:timeDuration></bpmn:timerEventDefinition>
    </bpmn:boundaryEvent>
    <bpmn:endEvent id="Cancelled" />
    <bpmn:sequenceFlow id="Timeout" sourceRef="Cancel" targetRef="Cancelled" />`,
  );
}

function addTargetWork(xml: string) {
  return withExpressions(xml)
    .replace(
      '<bpmn:startEvent id="Start" />',
      `<bpmn:startEvent id="Start" />
    <bpmn:parallelGateway id="Split" />
    <bpmn:intermediateCatchEvent id="Pause">
      <bpmn:timerEventDefinition><bpmn:timeDuration>"P2D"</bpmn:timeDuration></bpmn:timerEventDefinition>
    </bpmn:intermediateCatchEvent>
    <bpmn:serviceTask xmlns:getriebe="https://tokenjanitor.github.io/getriebe/bpmn/extensions/v1" id="Hold" getriebe:handler="hold-review" />
    <bpmn:endEvent id="PauseEnd" />
    <bpmn:endEvent id="ServiceEnd" />
    <bpmn:sequenceFlow id="ToCheck" sourceRef="Split" targetRef="Check" />
    <bpmn:sequenceFlow id="ToPause" sourceRef="Split" targetRef="Pause" />
    <bpmn:sequenceFlow id="ToService" sourceRef="Split" targetRef="Hold" />
    <bpmn:sequenceFlow id="FinishPause" sourceRef="Pause" targetRef="PauseEnd" />
    <bpmn:sequenceFlow id="FinishService" sourceRef="Hold" targetRef="ServiceEnd" />`,
    )
    .replace(
      'sourceRef="Start" targetRef="Check"',
      'sourceRef="Start" targetRef="Split"',
    );
}

function parallelCaller() {
  const call = / {4}<bpmn:callActivity[\s\S]+?<\/bpmn:callActivity>/.exec(
    caller,
  )?.[0];
  assert.ok(call);
  const second = call
    .replaceAll("CallReview", "CallSecond")
    .replaceAll("CallAmount", "SecondAmount")
    .replaceAll("CallApproved", "SecondApproved")
    .replaceAll("requestAmount", "secondAmount")
    .replaceAll("requestApproved", "secondApproved");
  return caller
    .replace(
      '<bpmn:startEvent id="Start" />',
      `
    <bpmn:property id="secondAmount" itemSubjectRef="AmountType" />
    <bpmn:property id="secondApproved" itemSubjectRef="ApprovalType" />
    <bpmn:startEvent id="Start" />
    <bpmn:parallelGateway id="Split" />
    <bpmn:parallelGateway id="Join" />`,
    )
    .replace(call, `${call}\n${second}`)
    .replace(
      'sourceRef="Start" targetRef="CallReview"',
      'sourceRef="Start" targetRef="Split"',
    )
    .replace(
      'sourceRef="CallReview" targetRef="Check"',
      'sourceRef="Join" targetRef="Check"',
    )
    .replace(
      "</bpmn:process>",
      `  <bpmn:sequenceFlow id="StartFirst" sourceRef="Split" targetRef="CallReview" />
    <bpmn:sequenceFlow id="StartSecond" sourceRef="Split" targetRef="CallSecond" />
    <bpmn:sequenceFlow id="DoneFirst" sourceRef="CallReview" targetRef="Join" />
    <bpmn:sequenceFlow id="DoneSecond" sourceRef="CallSecond" targetRef="Join" />
  </bpmn:process>`,
    );
}

function atDue<A, E>(time: number, operation: Effect.Effect<A, E>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(time);
      return yield* operation;
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

interface Deployment {
  readonly modelId: string;
  readonly versionId: string;
  readonly versionNumber: number;
}

interface Report {
  readonly deployable: boolean;
  readonly behaviorTargetVersionIds?: readonly string[];
  readonly behavioralChecks: readonly {
    readonly property: string;
    readonly limits: { readonly maxStates: number };
  }[];
  readonly diagnostics: readonly {
    readonly code: string;
    readonly elementId?: string;
  }[];
}

interface TaskSummary {
  readonly id: string;
  readonly instanceId: string;
  readonly versionId: string;
  readonly bpmnElementId: string;
  readonly scopePath?: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
    readonly targetVersionId?: string;
  }[];
  readonly state: string;
}

const deploy = async (actor: HttpClient, xml: string) =>
  json<Deployment>(await actor("POST", "/deployments", xml), 201);

const validate = async (actor: HttpClient, xml: string) =>
  json<Report>(await actor("POST", "/model-validations", xml));

const tasks = async (actor: HttpClient, instanceId: string) =>
  (
    await json<{ items: TaskSummary[] }>(
      await actor("GET", `/worklist?instanceId=${instanceId}`),
    )
  ).items;

const claim = async (actor: HttpClient, id: string) =>
  (
    await json<{
      currentAttempt: { id: string; inputs: Record<string, unknown> };
    }>(await actor("POST", `/tasks/${id}/claim`))
  ).currentAttempt;

const getInstance = async (actor: HttpClient, id: string) =>
  json<{
    status: string;
    data: object;
    issues: { type: string; bpmnElementId: string }[];
    userTasks: TaskSummary[];
    serviceTasks: { id: string; state: string }[];
    callHistory?: CallEvent[];
    modeledErrors?: ModeledErrorEvent[];
  }>(await actor("GET", `/instances/${id}`));

const start = async (
  actor: HttpClient,
  deployment: Deployment,
  requestAmount = "9500",
  extra: Record<string, string> = {},
) =>
  json<{ id: string }>(
    await actor("POST", `/models/${deployment.modelId}/instances`, {
      versionId: deployment.versionId,
      data: { requestAmount, ...extra },
    }),
    201,
  );

durableStorageSuite("Effect Call Activity", (storage) => {
  test("preflight and deploy use the expanded QName, import and latest startable port contract", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    await deploy(admin, target.replaceAll(namespace, `${namespace}:other`));

    const rejected = async (xml: string, code: string) => {
      const preflight = await validate(admin, xml);
      const deployment = await json<{ validation: Report }>(
        await admin("POST", "/deployments", xml),
        422,
      );
      assert.deepEqual(deployment.validation, preflight);
      assert.equal(preflight.deployable, false);
      assert.ok(
        preflight.diagnostics.some(
          (diagnostic) =>
            diagnostic.code === code && diagnostic.elementId === "CallReview",
        ),
      );
    };

    await rejected(caller, "call-target-not-found");
    await rejected(
      caller.replace(/ {2}<bpmn:import[^>]+\/>\n/, ""),
      "missing-call-import",
    );
    await rejected(
      caller.replace(`namespace="${namespace}"`, 'namespace="urn:other"'),
      "missing-call-import",
    );
    await rejected(
      caller.replace(' location="call-review.bpmn"', ""),
      "missing-call-import",
    );
    await rejected(
      caller.replace(
        'calledElement="review:Approval"',
        'calledElement="Approval"',
      ),
      "invalid-called-element",
    );

    const v1 = await deploy(admin, target);
    assert.equal((await validate(admin, caller)).deployable, true);
    const incompatible = await deploy(
      admin,
      target.replace("xsd:boolean", "xsd:string"),
    );
    await rejected(caller, "call-interface-mismatch");
    assert.equal(
      (await admin("POST", `/model-versions/${incompatible.versionId}/archive`))
        .status,
      204,
    );

    const callerVersion = await deploy(admin, caller);
    const detail = await json<{ callBindings: unknown }>(
      await admin("GET", `/model-versions/${callerVersion.versionId}`),
    );
    assert.deepEqual(detail.callBindings, [
      {
        callActivityId: "CallReview",
        targetVersionId: v1.versionId,
      },
    ]);
  });

  test("pins target versions and returns the result to a waiting caller exactly once", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    const reviewer = await signIn(origin, "reviewer");
    const requester = await signIn(origin, "requester");
    const targetV1 = await deploy(admin, target);
    const callerV1 = await deploy(admin, caller);
    const targetV2 = await deploy(
      admin,
      target
        .replaceAll('id="Check"', 'id="CheckV2"')
        .replaceAll('Ref="Check"', 'Ref="CheckV2"'),
    );
    const callerV2 = await deploy(admin, caller);
    assert.equal(callerV2.modelId, callerV1.modelId);
    assert.equal(callerV2.versionNumber, 2);
    assert.notEqual(callerV2.versionId, callerV1.versionId);
    assert.equal(
      (await admin("POST", `/model-versions/${targetV1.versionId}/archive`))
        .status,
      204,
    );
    await problem(
      await requester("POST", `/models/${targetV1.modelId}/instances`, {
        versionId: targetV1.versionId,
      }),
      409,
      "model-version-archived",
    );

    for (const [callerVersion, targetVersion, nodeId, approved] of [
      [callerV1, targetV1, "Check", false],
      [callerV2, targetV2, "CheckV2", true],
    ] as const) {
      const { id } = await start(requester, callerVersion);
      const waiting = await getInstance(admin, id);
      assert.equal(waiting.status, "active");
      assert.deepEqual(waiting.data, { requestAmount: "9500" });
      assert.deepEqual(await tasks(requester, id), []);
      const [review] = await tasks(reviewer, id);
      assert.ok(review);
      assert.equal(review.instanceId, id);
      assert.equal(review.versionId, targetVersion.versionId);
      assert.equal(review.bpmnElementId, nodeId);
      assert.ok(review.scopePath?.[0]?.id);
      assert.equal(
        review.scopePath[0].targetVersionId,
        targetVersion.versionId,
      );
      const execution = await json<{ activities: readonly TaskSummary[] }>(
        await admin("GET", `/admin/instances/${id}/execution`),
      );
      const inspected = execution.activities.find(({ id }) => id === review.id);
      assert.ok(inspected);
      assert.equal(inspected.versionId, targetVersion.versionId);
      assert.equal(inspected.bpmnElementId, nodeId);
      assert.deepEqual(inspected.scopePath, review.scopePath);

      const work = await claim(reviewer, review.id);
      assert.deepEqual(work.inputs, { amount: "9500" });

      const submit = () =>
        reviewer("POST", `/tasks/${review.id}/complete`, {
          attemptId: work.id,
          result: { approved },
        });
      await json(await submit());
      assert.equal((await submit()).status, 409);
      const returned = await getInstance(admin, id);
      assert.deepEqual(returned.data, {
        requestAmount: "9500",
        requestApproved: approved,
      });
      assert.deepEqual(returned.issues, []);

      const [followup, duplicate] = await tasks(requester, id);
      assert.ok(followup);
      assert.equal(duplicate, undefined);
      assert.equal(followup.versionId, callerVersion.versionId);
      assert.equal(followup.bpmnElementId, "Check");
      const next = await claim(requester, followup.id);
      assert.deepEqual(next.inputs, { approved });
      await json(
        await requester("POST", `/tasks/${followup.id}/complete`, {
          attemptId: next.id,
          result: {},
        }),
      );
      assert.equal((await getInstance(admin, id)).status, "completed");
    }
  });

  test("a target that finishes without the declared output leaves a problem on the call", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    const requester = await signIn(origin, "requester");
    const reviewer = await signIn(origin, "reviewer");
    const noOutput = target
      .replace(/ *<bpmn:dataOutput id="TaskApproved"[^>]+\/>\n/, "")
      .replace(
        "<bpmn:outputSet><bpmn:dataOutputRefs>TaskApproved</bpmn:dataOutputRefs></bpmn:outputSet>",
        "<bpmn:outputSet />",
      )
      .replace(
        / {4}<bpmn:dataOutputAssociation>[\s\S]+?<\/bpmn:dataOutputAssociation>/,
        "",
      );
    await deploy(admin, noOutput);
    const { id } = await start(requester, await deploy(admin, caller));
    const [review] = await tasks(reviewer, id);
    assert.ok(review);
    const attempt = await claim(reviewer, review.id);
    await json(
      await reviewer("POST", `/tasks/${review.id}/complete`, {
        attemptId: attempt.id,
        result: {},
      }),
    );
    const blocked = await getInstance(requester, id);
    assert.equal(blocked.status, "active");
    assert.deepEqual(blocked.data, { requestAmount: "9500" });
    assert.equal(blocked.issues.length, 1);
    assert.equal(blocked.issues[0]?.bpmnElementId, "CallReview");
    assert.ok(blocked.issues[0]?.type.endsWith("/invalid-call-output"));
    assert.deepEqual(await tasks(requester, id), []);
  });

  test("restores an archived nested binding across restarts on either side of return", async (t) => {
    const options = { storage: await storage(t) };
    let app = await createServer(options);
    t.onTestFinished(() => app.close());
    const connect = async () => {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const [admin, reviewer, requester] = await Promise.all(
        ["admin", "reviewer", "requester"].map((username) =>
          signIn(origin, username),
        ),
      );
      assert.ok(admin && reviewer && requester);
      return { admin, reviewer, requester };
    };
    let clients = await connect();
    const leaf = await deploy(clients.admin, target);
    const middle = await deploy(clients.admin, middleModel);
    const rootReport = await validate(clients.admin, nestedCaller);
    assert.deepEqual(
      rootReport.behaviorTargetVersionIds,
      [leaf.versionId, middle.versionId].sort(),
    );
    assert.ok(
      rootReport.behavioralChecks.every(({ limits }) => limits.maxStates > 0),
    );
    const root = await deploy(clients.admin, nestedCaller);
    await deploy(clients.admin, target);
    assert.equal(
      (await clients.admin("POST", `/model-versions/${leaf.versionId}/archive`))
        .status,
      204,
    );
    const { id } = await start(clients.requester, root);
    const [before] = await tasks(clients.reviewer, id);
    assert.ok(before);
    const attempt = await claim(clients.reviewer, before.id);
    const path = before.scopePath?.map(({ id, targetVersionId }) => ({
      id,
      targetVersionId,
    }));
    assert.deepEqual(
      path?.map(({ targetVersionId }) => targetVersionId),
      [middle.versionId, leaf.versionId],
    );
    assert.equal(new Set(path?.map(({ id }) => id)).size, 2);

    await app.close();
    app = await createServer(options);
    clients = await connect();
    const [restored] = await tasks(clients.reviewer, id);
    assert.deepEqual(restored, {
      ...before,
      ...restored,
      id: before.id,
      scopePath: before.scopePath,
    });
    await json(
      await clients.reviewer("POST", `/tasks/${before.id}/complete`, {
        attemptId: attempt.id,
        result: { approved: true },
      }),
    );
    const [acknowledge] = await tasks(clients.requester, id);
    assert.ok(acknowledge);
    assert.equal(acknowledge.versionId, middle.versionId);
    await finish(clients.requester, acknowledge.id, {});
    const afterReturn = await getInstance(clients.requester, id);
    assert.deepEqual(afterReturn.data, {
      requestAmount: "9500",
      requestApproved: true,
    });
    assert.deepEqual(
      afterReturn.callHistory?.map(({ event, targetVersionId }) => [
        event,
        targetVersionId,
      ]),
      [
        ["started", middle.versionId],
        ["started", leaf.versionId],
        ["returned", leaf.versionId],
        ["returned", middle.versionId],
      ],
    );
    const [outer] = await tasks(clients.requester, id);
    assert.ok(outer);
    assert.equal(outer.versionId, root.versionId);

    await app.close();
    app = await createServer(options);
    clients = await connect();
    assert.deepEqual(
      (await getInstance(clients.requester, id)).callHistory,
      afterReturn.callHistory,
    );
    assert.deepEqual(
      (await tasks(clients.requester, id)).map(({ id }) => id),
      [outer.id],
    );
    await finish(clients.requester, outer.id, {});
    assert.equal(
      (await getInstance(clients.requester, id)).status,
      "completed",
    );
  });

  test("keeps parallel calls of the same model and their data versions separate", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    const reviewer = await signIn(origin, "reviewer");
    const requester = await signIn(origin, "requester");
    const leaf = await deploy(admin, target);
    const root = await deploy(admin, parallelCaller());
    const { id } = await start(requester, root, "9500", {
      secondAmount: "10000",
    });
    const reviews = await tasks(reviewer, id);
    assert.equal(reviews.length, 2);
    const [first, second] = reviews;
    assert.ok(first && second);
    assert.equal(first.versionId, leaf.versionId);
    assert.equal(second.versionId, leaf.versionId);
    assert.notEqual(first.scopePath?.[0]?.id, second.scopePath?.[0]?.id);
    const rounds = [
      { review: first, attempt: await claim(reviewer, first.id) },
      { review: second, attempt: await claim(reviewer, second.id) },
    ];
    const nearly = rounds.find(
      ({ attempt }) => attempt.inputs.amount === "9500",
    );
    const next = rounds.find(
      ({ attempt }) => attempt.inputs.amount === "10000",
    );
    assert.ok(nearly && next);
    await json(
      await reviewer("POST", `/tasks/${nearly.review.id}/complete`, {
        attemptId: nearly.attempt.id,
        result: { approved: true },
      }),
    );
    assert.deepEqual(await tasks(requester, id), []);
    await json(
      await reviewer("POST", `/tasks/${next.review.id}/complete`, {
        attemptId: next.attempt.id,
        result: { approved: false },
      }),
    );
    const done = await getInstance(requester, id);
    assert.deepEqual(done.data, {
      requestAmount: "9500",
      requestApproved: true,
      secondAmount: "10000",
      secondApproved: false,
    });
    assert.deepEqual(
      done.callHistory?.map(({ event }) => event),
      ["started", "started", "returned", "returned"],
    );
    assert.equal((await tasks(requester, id)).length, 1);
  });

  test("a return committed before its Boundary Timer advances once", async (t) => {
    const { transactions, close } = await openStorage(await storage(t));
    t.onTestFinished(close);
    const { origin } = await listen(t, { transactions });
    const admin = await signIn(origin, "admin");
    const reviewer = await signIn(origin, "reviewer");
    const requester = await signIn(origin, "requester");
    await deploy(admin, target);
    const { id } = await start(
      requester,
      await deploy(admin, deadline(caller)),
    );
    const candidate = (await indexed()).find(
      ({ instanceId }) => instanceId === id,
    );
    assert.ok(candidate);
    const [review] = await tasks(reviewer, id);
    assert.ok(review);
    await finish(reviewer, review.id, { approved: true });
    assert.equal(
      await atDue(
        candidate.dueAt,
        transactions.run((tx) => processTimer(tx, candidate)),
      ),
      "ignored",
    );
    const completed = await getInstance(requester, id);
    assert.deepEqual(completed.data, {
      requestAmount: "9500",
      requestApproved: true,
    });
    assert.deepEqual(
      completed.callHistory?.map(({ event }) => event),
      ["started", "returned"],
    );
    assert.equal((await tasks(requester, id)).length, 1);

    function indexed() {
      return Effect.runPromise(
        transactions.run((tx) => {
          assert.ok(tx.timers);
          return tx.timers.list(Number.MAX_SAFE_INTEGER, 100);
        }),
      );
    }
  });

  test("a Boundary Timer withdraws the nested call before late task, timer and service results", async (t) => {
    const { transactions, close } = await openStorage(await storage(t));
    t.onTestFinished(close);
    const pending = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const handler = defineEffectServiceHandler(
      { inputs: {}, outputs: {} },
      () =>
        Effect.promise(async () => {
          pending.resolve();
          await reply.promise;
          delivered.resolve();
          return {};
        }),
    );
    t.onTestFinished(() => reply.resolve());
    const { origin } = await listen(t, {
      transactions,
      serviceHandlers: new Map([["hold-review", handler]]),
    });
    const admin = await signIn(origin, "admin");
    const reviewer = await signIn(origin, "reviewer");
    const requester = await signIn(origin, "requester");
    const leaf = await deploy(admin, addTargetWork(target));
    const middle = await deploy(admin, middleModel);
    const root = await deploy(admin, deadline(nestedCaller));
    await json(
      await admin("POST", "/users", {
        username: "unrelated",
        displayName: "Unrelated",
        password: "unrelated",
        roles: ["requester"],
      }),
      201,
    );
    const unrelated = await signIn(origin, "unrelated");
    const { id } = await start(requester, root);
    const [review] = await tasks(reviewer, id);
    assert.ok(review);
    assert.deepEqual(await tasks(unrelated, id), []);
    await problem(
      await unrelated("GET", `/instances/${id}`),
      404,
      "instance-not-found",
    );
    const attempt = await claim(reviewer, review.id);
    await problem(
      await unrelated("POST", `/tasks/${review.id}/complete`, {
        attemptId: attempt.id,
        result: { approved: true },
      }),
      404,
      "task-not-found",
    );
    await pending.promise;
    const timers = (
      await Effect.runPromise(
        transactions.run((tx) => {
          assert.ok(tx.timers);
          return tx.timers.list(Number.MAX_SAFE_INTEGER, 100);
        }),
      )
    ).filter(({ instanceId }) => instanceId === id);
    const [boundary, lateTimer] = timers;
    assert.ok(boundary && lateTimer);
    assert.equal(
      await atDue(
        boundary.dueAt,
        transactions.run((tx) => processTimer(tx, boundary)),
      ),
      "fired",
    );
    assert.equal(
      await atDue(
        lateTimer.dueAt,
        transactions.run((tx) => processTimer(tx, lateTimer)),
      ),
      "ignored",
    );
    assert.equal(
      (
        await reviewer("POST", `/tasks/${review.id}/complete`, {
          attemptId: attempt.id,
          result: { approved: true },
        })
      ).status,
      409,
    );
    reply.resolve();
    await delivered.promise;
    await vi.waitFor(async () => {
      const details = await getInstance(admin, id);
      assert.equal(details.status, "completed");
      assert.deepEqual(details.data, { requestAmount: "9500" });
      assert.deepEqual(details.issues, []);
      assert.deepEqual(
        details.serviceTasks.map(({ state }) => state),
        ["withdrawn"],
      );
      const withdrawn = await json<{ state: string }>(
        await admin("GET", `/tasks/${review.id}`),
      );
      assert.equal(withdrawn.state, "withdrawn");
      const events = details.callHistory ?? [];
      assert.deepEqual(
        events.map(({ event }) => event),
        ["started", "started", "withdrawn", "withdrawn"],
      );
      assert.deepEqual(
        new Set(
          events
            .filter(({ event }) => event === "withdrawn")
            .map(({ targetVersionId }) => targetVersionId),
        ),
        new Set([leaf.versionId, middle.versionId]),
      );
    });
  });
});

durableStorageSuite("Explicit BPMN Error", (storage) => {
  test("runs both separately deployed BPMN models directly and through HTTP", async (t) => {
    const { transactions, close } = await openStorage(await storage(t));
    t.onTestFinished(close);
    const { origin } = await listen(t, { transactions });
    const admin = await signIn(origin, "admin");
    const requester = await signIn(origin, "requester");
    const reviewer = await signIn(origin, "reviewer");
    const targetDeployment = await deploy(admin, errorTarget);
    const callerDeployment = await deploy(admin, errorCaller);
    const [target, caller] = await Effect.runPromise(
      transactions.run((tx) =>
        Effect.all([
          getModelVersion(tx, targetDeployment.versionId),
          getModelVersion(tx, callerDeployment.versionId),
        ]),
      ),
    );
    assert.ok(target && caller);
    assert.ok(target.definition.requiredCapabilities.includes("bpmn-error"));
    assert.ok(caller.definition.requiredCapabilities.includes("bpmn-error"));
    const workflow = compileVersion(
      caller,
      undefined,
      new Map([[target.id, target]]),
    );

    for (const [amount, expected] of [
      ["10", "Check"],
      ["-1", "Resolve"],
    ] as const) {
      let rootData = decodeProcessData(caller.definition.fields, {
        requestAmount: amount,
      });
      let instance = workflow.start();
      let returns = 0;
      let errors = 0;
      for (let step = 0; step < 40; step++) {
        const next = workflow.advance(instance, rootData);
        if (next.instance === instance) break;
        instance = next.instance;
        if (next.callReturn !== undefined) {
          returns++;
          rootData = { ...rootData, ...next.dataUpdates };
        }
        if (next.modeledError !== undefined) {
          errors++;
          assert.equal(next.modeledError.errorCode, "REVIEW_NOT_AVAILABLE");
          assert.equal(next.modeledError.handlerNodeId, "CatchReviewError");
          assert.equal(
            splitCalledElementId(next.modeledError.throwNodeId)?.elementId,
            "ThrowReviewError",
          );
          assert.equal(next.dataUpdates, undefined);
        }
        const review = instance.activities.find(
          (activity) =>
            splitCalledElementId(activity.nodeId)?.elementId === "Check",
        );
        if (review?.scopeExecutionId !== undefined) {
          instance = workflow.writeScopeData(
            workflow.completeActivity(instance, review.id).instance,
            review.scopeExecutionId,
            { reviewApproved: { kind: "boolean", value: true } },
          );
        }
      }
      assert.equal(instance.status, "running");
      assert.deepEqual(
        instance.activities.map(({ nodeId }) => nodeId),
        [expected],
      );
      assert.deepEqual(instance.scopeExecutions, []);
      assert.equal(returns, amount === "10" ? 1 : 0);
      assert.equal(errors, amount === "10" ? 0 : 1);
      assert.equal(
        rootData.requestApproved?.value,
        amount === "10" ? true : undefined,
      );

      const { id } = await start(requester, callerDeployment, amount);
      const reviews = await tasks(reviewer, id);
      if (amount === "10") {
        const [review] = reviews;
        assert.equal(reviews.length, 1);
        assert.ok(review);
        assert.equal(review.versionId, targetDeployment.versionId);
        await finish(reviewer, review.id, { approved: true });
      } else assert.deepEqual(reviews, []);
      const [followup, duplicate] = await tasks(requester, id);
      assert.equal(duplicate, undefined);
      assert.ok(followup);
      assert.equal(followup.bpmnElementId, expected);
      const current = await getInstance(admin, id);
      assert.deepEqual(
        current.data,
        amount === "10"
          ? { requestAmount: amount, requestApproved: true }
          : { requestAmount: amount },
      );
      assert.deepEqual(current.issues, []);
      assert.deepEqual(
        current.callHistory?.map(({ event }) => event),
        ["started", amount === "10" ? "returned" : "withdrawn"],
      );
      await finish(requester, followup.id, {});
      assert.equal((await getInstance(admin, id)).status, "completed");
    }
  });

  test("reports invalid Error Events consistently in preflight and deployment", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    await deploy(admin, errorTarget);
    for (const [xml, code] of [
      [
        errorCaller.replace(
          'errorRef="RequestReviewError"',
          'errorRef="ReviewRejection"',
        ),
        "invalid-error-reference",
      ],
      [
        errorCaller.replace('errorRef="RequestReviewError"', ""),
        "unsupported-error-catch-all",
      ],
      [
        errorCaller.replace(
          'errorCode="REVIEW_NOT_AVAILABLE"',
          'errorCode="  "',
        ),
        "invalid-error-code",
      ],
      [
        errorCaller.replace('errorCode="REVIEW_NOT_AVAILABLE"', ""),
        "invalid-error-code",
      ],
      [
        errorCaller.replace(
          'errorCode="REVIEW_NOT_AVAILABLE"',
          'errorCode="REVIEW_NOT_AVAILABLE" structureRef="xsd:string"',
        ),
        "unsupported-error-payload",
      ],
      [
        errorCaller.replace(
          'attachedToRef="CallReview"',
          'attachedToRef="Check"',
        ),
        "invalid-error-attachment",
      ],
      [
        errorCaller.replace('cancelActivity="true"', 'cancelActivity="false"'),
        "unsupported-error-event",
      ],
      [
        errorCaller.replace(
          "</bpmn:boundaryEvent>",
          `</bpmn:boundaryEvent>
        <bpmn:boundaryEvent id="DuplicateCatch" attachedToRef="CallReview">
          <bpmn:errorEventDefinition errorRef="RequestReviewError" />
        </bpmn:boundaryEvent>`,
        ),
        "duplicate-error-handler",
      ],
    ] as const) {
      const validation = await validate(admin, xml);
      assert.equal(validation.deployable, false, code);
      assert.ok(
        validation.diagnostics.some(
          (issue) =>
            issue.code === code &&
            issue.elementId ===
              (code === "duplicate-error-handler"
                ? "DuplicateCatch"
                : "CatchReviewError"),
        ),
        JSON.stringify(validation.diagnostics),
      );
      const rejected = await json<{ validation: Report }>(
        await admin("POST", "/deployments", xml),
        422,
      );
      assert.deepEqual(rejected.validation, validation);
    }
    const mismatch = errorCaller.replace(
      'errorCode="REVIEW_NOT_AVAILABLE"',
      'errorCode="review_not_available"',
    );
    assert.equal((await validate(admin, mismatch)).deployable, true);
    const published = await deploy(admin, mismatch);
    const { id } = await start(admin, published, "-1");
    assert.deepEqual(await tasks(admin, id), []);
    const failed = await getInstance(admin, id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.issues.length, 1);
    assert.equal(failed.issues[0]?.bpmnElementId, "ThrowReviewError");
    assert.equal(failed.modeledErrors?.[0]?.handler, undefined);
    assert.equal(failed.modeledErrors?.[0]?.errorCode, "REVIEW_NOT_AVAILABLE");
  });
  test("chooses the nearest exact handler across bound versions and persists the result", async (t) => {
    const settings = await storage(t);
    const first = await createServer({ storage: settings });
    t.onTestFinished(first.close);
    const firstOrigin = await first.listen({ host: "127.0.0.1", port: 0 });
    const admin = await signIn(firstOrigin, "admin");
    const requester = await signIn(firstOrigin, "requester");
    const leaf = await deploy(admin, errorTarget);
    const sourceNamespace = "urn:getriebe:error-example:review";
    const originalCaller = "urn:getriebe:error-example:request";
    const caughtInstances = new Map<
      string,
      Awaited<ReturnType<typeof getInstance>>
    >();
    for (const matchingInner of [true, false]) {
      const middleName = `urn:getriebe:error-example:middle-${matchingInner}`;
      const middleXml = errorCaller
        .replace(originalCaller, middleName)
        .replace(
          / {4}<bpmn:property id="requestAmount"[^>]*>\n {4}<bpmn:property id="requestApproved"[^>]*>/,
          `    <bpmn:ioSpecification>
      <bpmn:dataInput id="requestAmount" name="amount" itemSubjectRef="AmountType" />
      <bpmn:dataOutput id="requestApproved" name="approved" itemSubjectRef="ApprovalType" />
      <bpmn:inputSet><bpmn:dataInputRefs>requestAmount</bpmn:dataInputRefs></bpmn:inputSet>
      <bpmn:outputSet><bpmn:dataOutputRefs>requestApproved</bpmn:dataOutputRefs></bpmn:outputSet>
    </bpmn:ioSpecification>`,
        )
        .replace(
          /(<bpmn:process[^>]*>[\s\S]+?<\/bpmn:ioSpecification>)/,
          '$1\n    <bpmn:startEvent id="OuterStart" /><bpmn:subProcess id="Embedded">',
        )
        .replace(
          "</bpmn:process>",
          `</bpmn:subProcess>
          <bpmn:endEvent id="OuterEnd" />
          <bpmn:sequenceFlow id="EnterEmbedded" sourceRef="OuterStart" targetRef="Embedded" />
          <bpmn:sequenceFlow id="LeaveEmbedded" sourceRef="Embedded" targetRef="OuterEnd" />
        </bpmn:process>`,
        )
        .replace(
          'errorCode="REVIEW_NOT_AVAILABLE"',
          matchingInner
            ? 'errorCode="REVIEW_NOT_AVAILABLE"'
            : 'errorCode="NOT_THIS_ERROR"',
        );
      const middle = await deploy(admin, middleXml);
      const root = await deploy(
        admin,
        errorCaller
          .replaceAll(sourceNamespace, middleName)
          .replace(originalCaller, `${originalCaller}:${matchingInner}`),
      );
      const { id } = await start(requester, root, "-1");
      const expected = matchingInner ? middle : root;
      const [resolve, extra] = await tasks(requester, id);
      assert.ok(resolve);
      assert.equal(extra, undefined);
      assert.equal(resolve.bpmnElementId, "Resolve");
      assert.equal(resolve.versionId, expected.versionId);
      const record = await getInstance(admin, id);
      caughtInstances.set(id, record);
      const [event] = record.modeledErrors ?? [];
      assert.equal(record.modeledErrors?.length, 1);
      assert.equal(event?.errorCode, "REVIEW_NOT_AVAILABLE");
      assert.deepEqual(event?.source, {
        bpmnElementId: "ThrowReviewError",
        versionId: leaf.versionId,
      });
      assert.deepEqual(
        event?.scopePath?.map(({ bpmnElementId, targetVersionId }) => [
          bpmnElementId,
          targetVersionId,
        ]),
        [
          ["CallReview", middle.versionId],
          ["Embedded", undefined],
          ["CallReview", leaf.versionId],
        ],
      );
      assert.equal(event?.handler?.bpmnElementId, "CatchReviewError");
      assert.equal(event?.handler?.versionId, expected.versionId);
      assert.equal(
        event?.handler?.callExecutionId,
        event?.scopePath?.[matchingInner ? 2 : 0]?.id,
      );
      assert.equal(
        record.callHistory?.filter(({ event }) => event === "withdrawn").length,
        matchingInner ? 1 : 2,
      );
      assert.equal(
        record.callHistory?.filter(({ event }) => event === "returned").length,
        0,
      );
      await problem(
        await (await signIn(firstOrigin, "reviewer"))(
          "GET",
          `/instances/${id}`,
        ),
        404,
        "instance-not-found",
      );
    }

    const unmatched = await deploy(
      admin,
      errorCaller
        .replace(originalCaller, `${originalCaller}:unhandled`)
        .replace('errorCode="REVIEW_NOT_AVAILABLE"', 'errorCode="OTHER_ERROR"'),
    );
    const { id: failedId } = await start(requester, unmatched, "-1");
    const before = await getInstance(admin, failedId);
    await first.close();
    const second = await listen(t, { storage: settings });
    const restarted = await signIn(second.origin, "admin");
    for (const [id, record] of caughtInstances)
      assert.deepEqual(await getInstance(restarted, id), record);
    const after = await getInstance(restarted, failedId);
    assert.deepEqual(after, before);
    assert.equal(after.status, "failed");
    const { items } = await json<{
      items: { instanceId: string; modeledError?: ModeledErrorEvent }[];
    }>(await restarted("GET", "/admin/problems"));
    const work = items.filter(({ instanceId }) => instanceId === failedId);
    assert.equal(work.length, 1);
    assert.deepEqual(work[0]?.modeledError, after.modeledErrors?.[0]);
    const execution = await json<{ modeledErrors: ModeledErrorEvent[] }>(
      await restarted("GET", `/admin/instances/${failedId}/execution`),
    );
    assert.deepEqual(execution.modeledErrors, after.modeledErrors);
  });

  test("serializes timer interruption and BPMN Error in both orders", async (t) => {
    const targetAfterTask = addTargetWork(target)
      .replaceAll(
        "urn:getriebe:call-example:review",
        "urn:getriebe:error-example:review",
      )
      .replace(
        "<bpmn:process ",
        '<bpmn:error id="ReviewRejection" errorCode="REVIEW_NOT_AVAILABLE" /><bpmn:process ',
      )
      .replace(
        '<bpmn:endEvent id="End" />',
        '<bpmn:endEvent id="End"><bpmn:errorEventDefinition errorRef="ReviewRejection" /></bpmn:endEvent>',
      );
    const pending = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<void>>
    >();
    const delivered = new Set<string>();
    const hold = defineEffectServiceHandler(
      { inputs: {}, outputs: {} },
      (_, { instanceId }) =>
        Effect.promise(async () => {
          const reply = Promise.withResolvers<void>();
          pending.set(instanceId, reply);
          await reply.promise;
          delivered.add(instanceId);
          return {};
        }),
    );
    t.onTestFinished(() => {
      for (const reply of pending.values()) reply.resolve();
    });
    // The task, service and intermediate timer share the called scope, while the
    // Deadline and Error Boundary Event compete to leave its Call Activity.
    const durable = await openStorage(await storage(t));
    t.onTestFinished(durable.close);
    const testServer = await listen(t, {
      transactions: durable.transactions,
      serviceHandlers: new Map([["hold-review", hold]]),
    });
    const appAdmin = await signIn(testServer.origin, "admin");
    const appRequester = await signIn(testServer.origin, "requester");
    const appReviewer = await signIn(testServer.origin, "reviewer");
    await deploy(appAdmin, targetAfterTask);
    const published = await deploy(appAdmin, deadline(errorCaller));

    for (const timerFirst of [false, true]) {
      const { id } = await start(appRequester, published);
      const reply = await vi.waitFor(() => {
        const entry = pending.get(id);
        assert.ok(entry);
        return entry;
      });
      const [task] = await tasks(appReviewer, id);
      assert.ok(task);
      const attempt = await claim(appReviewer, task.id);
      const candidates = await Effect.runPromise(
        durable.transactions.run((tx) => {
          assert.ok(tx.timers);
          return tx.timers.list(Number.MAX_SAFE_INTEGER, 100);
        }),
      );
      const timer = candidates.find(
        (candidate) =>
          candidate.instanceId === id &&
          candidate.kind === "workflow" &&
          candidate.activityId.startsWith("scope:"),
      );
      assert.ok(timer?.kind === "workflow");
      const tick = () =>
        atDue(
          timer.dueAt,
          durable.transactions.run((tx) => processTimer(tx, timer)),
        );
      const complete = () =>
        appReviewer("POST", `/tasks/${task.id}/complete`, {
          attemptId: attempt.id,
          result: { approved: true },
        });
      if (timerFirst) {
        await tick();
        assert.equal((await complete()).status, 409);
      } else {
        await json(await complete());
        await tick();
      }
      const result = await getInstance(appAdmin, id);
      assert.equal(result.status, timerFirst ? "completed" : "active");
      assert.equal(result.modeledErrors?.length ?? 0, timerFirst ? 0 : 1);
      assert.deepEqual(
        result.callHistory?.map(({ event }) => event),
        ["started", "withdrawn"],
      );
      assert.equal(result.serviceTasks[0]?.state, "withdrawn");
      reply.resolve();
      await vi.waitFor(() => assert.ok(delivered.has(id)));
      assert.deepEqual(await getInstance(appAdmin, id), result);
      assert.deepEqual(result.data, { requestAmount: "9500" });
      assert.equal((await tasks(appRequester, id)).length, timerFirst ? 0 : 1);
      const remaining = await Effect.runPromise(
        durable.transactions.run((tx) => {
          assert.ok(tx.timers);
          return tx.timers.list(Number.MAX_SAFE_INTEGER, 100);
        }),
      );
      assert.equal(
        remaining.some((entry) => entry.instanceId === id),
        false,
      );
    }
  });
});
