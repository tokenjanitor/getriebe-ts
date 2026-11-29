import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { longValue } from "@getriebe/process-values";
import { defineServiceHandler, makeServer } from "@getriebe/server";
import { Effect } from "effect";
import {
  type HttpClient,
  json,
  signIn,
} from "../../server-test/support/http-client.ts";
import type {
  CallEvent,
  ModeledErrorEvent,
} from "../src/instances/repository.ts";

interface Order {
  readonly amount: string;
  readonly revision: bigint;
}

interface ModelVersion {
  readonly modelId: string;
  readonly versionId: string;
}

interface Task {
  readonly id: string;
  readonly versionId: string;
  readonly bpmnElementId: string;
  readonly scopePath?: readonly { readonly id: string }[];
  readonly multiInstance?: { readonly item: string };
}

interface Attempt {
  readonly id: string;
  readonly inputs: object;
}

interface Instance {
  readonly status: string;
  readonly data: {
    readonly approved?: boolean;
    readonly submittedRevision: string;
    readonly orderAmount: string;
  };
  readonly issues: readonly unknown[];
  readonly callHistory?: readonly CallEvent[];
  readonly modeledErrors?: readonly ModeledErrorEvent[];
}

async function task(
  actor: HttpClient,
  instanceId: string,
  bpmnElementId: string,
): Promise<Task> {
  const deadline = Date.now() + 5_000;
  do {
    const { items } = await json<{ items: Task[] }>(
      await actor("GET", `/worklist?instanceId=${instanceId}`),
    );
    const matching = items.filter(
      (item) => item.bpmnElementId === bpmnElementId,
    );
    assert.ok(matching.length < 2, `Duplicate ${bpmnElementId} task`);
    if (matching[0] !== undefined) return matching[0];
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`No ${bpmnElementId} task opened for ${instanceId}`);
}

async function claim(actor: HttpClient, taskId: string): Promise<Attempt> {
  return (
    await json<{ currentAttempt: Attempt }>(
      await actor("POST", `/tasks/${taskId}/claim`),
    )
  ).currentAttempt;
}

async function complete(
  actor: HttpClient,
  taskId: string,
  attemptId: string,
  result: object,
) {
  await json(
    await actor("POST", `/tasks/${taskId}/complete`, { attemptId, result }),
  );
}

const orders = new Map<string, Order>([
  ["steady", { amount: "9500", revision: 1n }],
  ["changed", { amount: "9500", revision: 1n }],
  ["declined", { amount: "9500", revision: 1n }],
]);

function order(id: string): Order {
  const value = orders.get(id);
  assert.ok(value, `Missing demo order ${id}`);
  return value;
}

const readRevision = defineServiceHandler(
  { inputs: { orderId: "string" }, outputs: { revision: "long" } },
  ({ orderId }) => ({ revision: longValue(order(orderId.value).revision) }),
);

async function demonstrate(origin: string) {
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const confirmer = await signIn(origin, "reviewer");
  async function registerReviewer(username: string, role: string) {
    await json(await admin("POST", "/roles", { key: role, name: role }), 201);
    await json(
      await admin("POST", "/users", {
        username,
        password: username,
        roles: [role],
      }),
      201,
    );
    return signIn(origin, username);
  }
  const budget = await registerReviewer("budget", "budget-reviewer");
  const purchasing = await registerReviewer(
    "purchasing",
    "purchasing-reviewer",
  );
  const compliance = await registerReviewer(
    "compliance",
    "compliance-reviewer",
  );
  await json(
    await admin("POST", "/roles", {
      key: "senior-reviewer",
      name: "Senior reviewer",
    }),
    201,
  );
  const base = new URL("../examples/", import.meta.url);
  const deploy = async (xml: string) =>
    json<ModelVersion>(await admin("POST", "/deployments", xml), 201);
  const reviewXml = await readFile(
    new URL("review-round-with-order-revision.bpmn", base),
    "utf8",
  );
  const review = await deploy(reviewXml);
  const caller = await deploy(
    await readFile(
      new URL("order-approval-with-order-revision.bpmn", base),
      "utf8",
    ),
  );
  const start = async (orderId: string) => {
    const { amount, revision } = order(orderId);
    const { id } = await json<{ id: string }>(
      await requester("POST", `/models/${caller.modelId}/instances`, {
        versionId: caller.versionId,
        data: {
          orderId,
          orderAmount: amount,
          submittedRevision: String(revision),
        },
      }),
      201,
    );
    return id;
  };
  const inspect = async (id: string) =>
    json<Instance>(await requester("GET", `/instances/${id}`));
  async function prepareVotes(
    id: string,
    orderId: string,
    actors: readonly HttpClient[],
  ) {
    const expected = order(orderId);
    return Promise.all(
      actors.map(async (actor) => {
        const work = await task(actor, id, "reviewOrder");
        const attempt = await claim(actor, work.id);
        assert.equal(work.versionId, review.versionId);
        assert.ok(work.multiInstance);
        assert.deepEqual(attempt.inputs, {
          reviewKind: work.multiInstance.item,
          amount: expected.amount,
          revision: String(expected.revision),
          orderId,
        });
        assert.ok(work.scopePath?.at(-1)?.id);
        return {
          work,
          vote: (approved: boolean) =>
            complete(actor, work.id, attempt.id, { reviewVote: approved }),
        };
      }),
    );
  }
  async function confirm(id: string) {
    const work = await task(confirmer, id, "confirmOrder");
    const attempt = await claim(confirmer, work.id);
    await complete(confirmer, work.id, attempt.id, {});
    const instance = await inspect(id);
    assert.equal(instance.status, "completed");
    assert.equal(instance.data.approved, true);
    assert.deepEqual(instance.issues, []);
    return instance;
  }

  const stableId = await start("steady");
  const [stableBudget, stablePurchasing] = await prepareVotes(
    stableId,
    "steady",
    [budget, purchasing],
  );
  assert.ok(stableBudget && stablePurchasing);
  await stableBudget.vote(true);
  await stablePurchasing.vote(true);
  const stable = await confirm(stableId);
  assert.equal(stable.modeledErrors, undefined);
  assert.deepEqual(
    stable.callHistory?.map(({ event }) => event),
    ["started", "returned"],
  );
  console.log("Unchanged revision reached confirmation", {
    instanceId: stableId,
    data: stable.data,
    callHistory: stable.callHistory,
  });

  const declinedId = await start("declined");
  const [declining, remaining] = await prepareVotes(declinedId, "declined", [
    budget,
    purchasing,
  ]);
  assert.ok(declining && remaining);
  await declining.vote(false);
  await remaining.vote(true);
  await task(requester, declinedId, "reviseOrder");
  assert.equal((await inspect(declinedId)).data.approved, false);
  assert.equal((await inspect(declinedId)).modeledErrors, undefined);
  console.log("Regular rejection opened Revise order", {
    instanceId: declinedId,
  });

  const changedId = await start("changed");
  const firstRound = await prepareVotes(changedId, "changed", [
    budget,
    purchasing,
  ]);
  const [first, last] = firstRound;
  assert.ok(first && last);
  await first.vote(true);
  orders.set("changed", { amount: "12000", revision: 2n });
  console.log(
    "Updated the current order from revision 1 to 2 before the last vote",
  );
  await last.vote(true);

  const resubmit = await task(requester, changedId, "resubmitOrder");
  const caught = await inspect(changedId);
  const [error] = caught.modeledErrors ?? [];
  assert.equal(caught.modeledErrors?.length, 1);
  assert.deepEqual(error?.source, {
    bpmnElementId: "throwReviewBasisChanged",
    versionId: review.versionId,
  });
  assert.equal(error?.errorCode, "REVIEW_BASIS_CHANGED");
  assert.equal(error?.handler?.bpmnElementId, "catchReviewBasisChanged");
  assert.equal(error?.handler?.versionId, caller.versionId);
  assert.equal(
    error?.handler?.callExecutionId,
    first.work.scopePath?.at(-1)?.id,
  );
  assert.equal(caught.data.approved, undefined);
  assert.deepEqual(
    caught.callHistory?.map(({ event }) => event),
    ["started", "withdrawn"],
  );
  assert.deepEqual(caught.issues, []);
  console.log("Error Boundary Event opened Resubmit order", {
    instanceId: changedId,
    taskId: resubmit.id,
  });
  console.dir(error, { depth: null });

  const newerVersion = await deploy(
    reviewXml.replace(
      "Review round with a revision check",
      "Review round with a revision check (new version)",
    ),
  );
  assert.notEqual(newerVersion.versionId, review.versionId);
  const resubmission = await claim(requester, resubmit.id);
  assert.deepEqual(resubmission.inputs, { orderId: "changed" });
  const updated = order("changed");
  await complete(requester, resubmit.id, resubmission.id, {
    amount: updated.amount,
    revision: String(updated.revision),
  });
  const secondRound = await prepareVotes(changedId, "changed", [
    budget,
    purchasing,
    compliance,
  ]);
  assert.deepEqual(
    secondRound.map(({ work }) => work.multiInstance?.item),
    ["budget", "einkauf", "compliance"],
  );
  const newScope = secondRound[0]?.work.scopePath?.at(-1)?.id;
  assert.ok(newScope);
  assert.notEqual(newScope, first.work.scopePath?.at(-1)?.id);
  assert.ok(
    secondRound.every(
      ({ work }) =>
        work.scopePath?.at(-1)?.id === newScope &&
        firstRound.every(({ work: previous }) => previous.id !== work.id),
    ),
  );
  console.log("Resubmitted revision 2 opened a fresh review round", {
    executionId: newScope,
    versionId: review.versionId,
    newerVersionId: newerVersion.versionId,
    taskIds: secondRound.map(({ work }) => work.id),
  });
  for (const { vote } of secondRound) await vote(true);
  const final = await confirm(changedId);
  assert.equal(final.data.submittedRevision, "2");
  assert.equal(final.data.orderAmount, "12000");
  assert.equal(final.modeledErrors?.length, 1);
  assert.deepEqual(
    final.callHistory?.map(({ event }) => event),
    ["started", "withdrawn", "started", "returned"],
  );
  console.log("Updated order approved", {
    instanceId: changedId,
    data: final.data,
    callHistory: final.callHistory,
  });
}

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* makeServer({
        bootstrap: { demo: true },
        examples: true,
        storage: { kind: "sqlite", path: ":memory:" },
        serviceHandlers: new Map([["read-order-revision", readRevision]]),
      });
      const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
      yield* Effect.promise(() => demonstrate(origin));
    }),
  ),
);
