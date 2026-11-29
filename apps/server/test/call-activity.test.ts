import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { listen } from "./fixture.ts";

const caller = readFileSync(
  new URL("../examples/call-request.bpmn", import.meta.url),
  "utf8",
);
const target = readFileSync(
  new URL("../examples/call-review.bpmn", import.meta.url),
  "utf8",
);
const namespace = "urn:getriebe:call-example:review";

interface Deployment {
  readonly modelId: string;
  readonly versionId: string;
  readonly versionNumber: number;
}

interface Report {
  readonly deployable: boolean;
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
  }>(await actor("GET", `/instances/${id}`));

const start = async (
  actor: HttpClient,
  deployment: Deployment,
  requestAmount = "9500",
) =>
  json<{ id: string }>(
    await actor("POST", `/models/${deployment.modelId}/instances`, {
      versionId: deployment.versionId,
      data: { requestAmount },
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
    const blocked = await getInstance(admin, id);
    assert.equal(blocked.status, "active");
    assert.deepEqual(blocked.data, { requestAmount: "9500" });
    assert.equal(blocked.issues.length, 1);
    assert.equal(blocked.issues[0]?.bpmnElementId, "CallReview");
    assert.ok(blocked.issues[0]?.type.endsWith("/invalid-call-output"));
    assert.deepEqual(await tasks(requester, id), []);
  });
});
