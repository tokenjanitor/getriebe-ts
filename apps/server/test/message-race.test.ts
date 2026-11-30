import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkModelBehavior,
  defaultBehaviorLimits,
} from "@getriebe/model-check";
import { PersistenceError } from "@getriebe/persistence";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { type TestContext, test } from "vitest";
import { importBpmn } from "../../../packages/bpmn/src/index.ts";
import { compile } from "../../../packages/model-check/src/compile.ts";
import { explore } from "../../../packages/model-check/src/explore.ts";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  type CommitOutcome,
  isLoopbackPostgres,
  postgresCommitRelay,
} from "../../server-test/support/postgres-commit-relay.ts";
import {
  durableStorageSuite,
  postgresStorage,
  postgresUrl,
  type TestStorage,
} from "../../server-test/support/storage-fixture.ts";
import { findAccountByUsername } from "../src/auth/accounts.ts";
import {
  CommitUnknown,
  defineMessageAdapter,
  makeServer,
  type ServerOptions,
  type TransactionService,
} from "../src/index.ts";
import { getProcessInstance } from "../src/instances/repository.ts";
import { processTimer } from "../src/instances/timer-worker.ts";
import { messagePermissions, receiveMessage } from "../src/messages/inbox.ts";
import { readReceipt } from "../src/messages/receipts.ts";
import type { StorageTransaction } from "../src/persistence/transactions.ts";
import { openStorage } from "./fixture.ts";

const read = (name: string) =>
  readFileSync(
    new URL(`../../../packages/bpmn/fixtures/${name}`, import.meta.url),
    "utf8",
  );
const bpmn = read("purchase-order-deadline.bpmn");
const schemaFiles = {
  "purchase-order-messages.xsd": read("purchase-order-messages.xsd"),
};
const ns = "urn:example:procurement";
const confirmation = { namespace: ns, id: "PurchaseOrderConfirmed.V1" };
const initialTime = 1_800_000_000_000;

const nested = bpmn
  .replace('id="PurchaseOrderWithDeadline"', 'id="CancellableOrder"')
  .replace(
    "procurement:PurchaseOrderWithDeadline",
    "procurement:CancellableOrder",
  )
  .replace(
    '    <bpmn:startEvent id="OrderReady" />',
    `
    <bpmn:startEvent id="ScopeReady" />
    <bpmn:subProcess id="ExchangeScope" name="Exchange order">
    <bpmn:startEvent id="OrderReady" />`,
  )
  .replace(
    "  </bpmn:process>",
    `
    </bpmn:subProcess>
    <bpmn:boundaryEvent id="AbortExchange" attachedToRef="ExchangeScope">
      <bpmn:timerEventDefinition>
        <bpmn:timeDuration xsi:type="bpmn:tFormalExpression"
          language="https://tokenjanitor.github.io/getriebe/languages/expression/v1">"PT2S"</bpmn:timeDuration>
      </bpmn:timerEventDefinition>
    </bpmn:boundaryEvent>
    <bpmn:endEvent id="FinishedScope" />
    <bpmn:endEvent id="CancelledScope" />
    <bpmn:sequenceFlow id="BeginScope" sourceRef="ScopeReady" targetRef="ExchangeScope" />
    <bpmn:sequenceFlow id="FinishScope" sourceRef="ExchangeScope" targetRef="FinishedScope" />
    <bpmn:sequenceFlow id="CancelScope" sourceRef="AbortExchange" targetRef="CancelledScope" />
  </bpmn:process>`,
  );

const startApp = Effect.fn("MessageRaceTest.startApp")(function* (
  options: ServerOptions,
) {
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const app = yield* Scope.provide(makeServer(options), scope);
  const origin = yield* app.listen({ host: "127.0.0.1", port: 0 });
  return { origin, close: Scope.close(scope, Exit.void) };
});
const loadTimers = (transactions: TransactionService) =>
  transactions.run((tx) => {
    assert.ok(tx.timers);
    return tx.timers.list(Number.MAX_SAFE_INTEGER, 32);
  });

interface Receipt {
  readonly receiptId: string;
  readonly status: "buffered" | "consumed" | "late" | "cancelled";
  readonly instanceId: string;
}

interface Details {
  readonly data: Readonly<Record<string, unknown>>;
  readonly userTasks: readonly { readonly bpmnElementId: string }[];
  readonly messageDispatches: readonly {
    readonly id: string;
    readonly status: string;
    readonly correlation: string;
    readonly resolution?: {
      readonly kind: string;
      readonly at: string;
      readonly activityId?: string;
    };
    readonly reply?: { readonly status: string; readonly receivedAt: string };
  }[];
}

const details = (admin: HttpClient, id: string) =>
  admin("GET", `/instances/${id}`).then((res) => json<Details>(res));
const body = (purchaseOrderId: string, messageId = purchaseOrderId) => ({
  message: confirmation,
  messageId,
  payload: { purchaseOrderId },
});

const configureRace = Effect.fn("MessageRaceTest.configureRace")(function* (
  transactions: TransactionService,
) {
  const bootstrap = yield* startApp({ transactions });
  const reviewer = yield* transactions.run((tx) =>
    findAccountByUsername(tx, "reviewer"),
  );
  assert.ok(reviewer);
  yield* bootstrap.close;
  const messageSenderGrants = new Map([[reviewer.id, [confirmation]]]);
  const adapter = defineMessageAdapter(
    {
      message: {
        type: { namespace: ns, id: "PurchaseOrderIssued.V1" },
        fields: {
          purchaseOrderId: { kind: "string", required: true },
          supplierId: { kind: "string", required: true },
          amount: { kind: "decimal", required: true },
        },
      },
      recipientField: "supplierId",
      recipientAccounts: new Map([["supplier", reviewer.id]]),
      verifyAcceptance: (_delivery, reference) =>
        Effect.succeed(reference === "verified"),
    },
    (_delivery, payload) =>
      Effect.succeed(
        payload.purchaseOrderId.value === "CANCEL" ||
          payload.purchaseOrderId.value === "BUFFER"
          ? ({ status: "unknown" } as const)
          : ({ status: "accepted", reference: "transport-accepted" } as const),
      ),
  );
  return { reviewer, messageSenderGrants, messageAdapters: [adapter] };
});

const deploy = (admin: HttpClient, xml: string) =>
  Effect.promise(() =>
    admin("POST", "/deployments", { bpmn: xml, schemaFiles }).then((res) =>
      json<{ modelId: string }>(res, 201),
    ),
  );

const startOrder = (
  admin: HttpClient,
  modelId: string,
  purchaseOrderId: string,
) =>
  Effect.promise(() =>
    admin("POST", `/models/${modelId}/instances`, {
      data: { purchaseOrderId, supplierId: "supplier", amount: "1.25" },
    }).then((res) => json<{ id: string }>(res, 201)),
  );

const awaitDispatch = Effect.fn("MessageRaceTest.awaitDispatch")(function* (
  admin: HttpClient,
  instanceId: string,
  expected: string,
) {
  let status: string | undefined;
  for (let attempt = 0; attempt < 40; attempt++) {
    yield* TestClock.adjust(100);
    yield* Effect.promise(() => delay(5));
    status = (yield* Effect.promise(() => details(admin, instanceId)))
      .messageDispatches[0]?.status;
    if (status === expected) return;
  }
  assert.equal(status, expected);
});

test("the gateway validates both native branches and the checker explores both outcomes", () => {
  const imported = importBpmn(bpmn, { schemaFiles });
  assert.equal(imported.status, "valid", JSON.stringify(imported.diagnostics));
  if (imported.status !== "valid") return;
  const behavior = checkModelBehavior(imported.model);
  assert.equal(behavior.closed, true);
  const explored = explore(
    compile(imported.model, defaultBehaviorLimits.maxLiveTokens),
    defaultBehaviorLimits,
  );
  const observed = new Set(
    explored.states.flatMap(({ edges }) =>
      edges.map(({ action }) => action.step.elementId),
    ),
  );
  assert.ok(observed.has("Confirmed") && observed.has("FollowedUp"));
  assert.equal(
    behavior.behavioralChecks.find(
      ({ property }) => property === "clean-completion",
    )?.result,
    "proven",
  );
  assert.equal(
    behavior.behavioralChecks.find(
      ({ property }) => property === "option-to-complete",
    )?.result,
    "unknown",
  );
  assert.ok(
    behavior.behavioralChecks.some(({ assumptions }) =>
      assumptions.some((a) => a.includes("omits time, buffering")),
    ),
  );
  const instantiating = bpmn.replace(
    'id="MessageOrDeadline"',
    'id="MessageOrDeadline" instantiate="true"',
  );
  const rejected = importBpmn(instantiating, { schemaFiles });
  assert.equal(rejected.status, "invalid");
  assert.ok(
    rejected.diagnostics.some(
      ({ code }) => code === "unsupported-event-gateway",
    ),
  );
});

durableStorageSuite("message or deadline", (storage) => {
  test("persists one winner, reads back late replies, and cancels the buffer on scope withdrawal", async (t) => {
    const database = await storage(t);
    let db = await openStorage(database);
    t.onTestFinished(() => db.close());
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(initialTime);
        const { reviewer, ...configuration } = yield* configureRace(
          db.transactions,
        );
        const first = yield* startApp({
          ...configuration,
          transactions: db.transactions,
        });
        const admin = yield* Effect.promise(() =>
          signIn(first.origin, "admin"),
        );
        const supplier = yield* Effect.promise(() =>
          signIn(first.origin, "reviewer"),
        );
        const regularModel = (yield* deploy(admin, bpmn)).modelId;
        const scopeModel = (yield* deploy(admin, nested)).modelId;
        const messageFirst = (yield* startOrder(admin, regularModel, "MESSAGE"))
          .id;
        const timerFirst = (yield* startOrder(admin, regularModel, "TIMER")).id;
        yield* awaitDispatch(admin, messageFirst, "accepted");
        yield* awaitDispatch(admin, timerFirst, "accepted");
        let scheduled = yield* loadTimers(db.transactions);
        const messageTimer = scheduled.find(
          ({ instanceId }) => instanceId === messageFirst,
        );
        const timer = scheduled.find(
          ({ instanceId }) => instanceId === timerFirst,
        );
        assert.ok(messageTimer && timer);
        assert.ok(
          messageTimer.dueAt > initialTime + 9_999 &&
            timer.dueAt > initialTime + 9_999,
        );

        const waitingToConfirm = (yield* startOrder(
          admin,
          regularModel,
          "BUFFER",
        )).id;
        yield* awaitDispatch(admin, waitingToConfirm, "unknown");
        const aborted = (yield* startOrder(admin, scopeModel, "CANCEL")).id;
        const buffers = yield* Effect.promise(async () => {
          const a = await json<Receipt>(
            await supplier("POST", "/messages", body("CANCEL")),
          );
          const b = await json<Receipt>(
            await supplier("POST", "/messages", body("BUFFER")),
          );
          assert.equal(a.status, "buffered");
          assert.equal(b.status, "buffered");
          return { a, b };
        });
        scheduled = yield* loadTimers(db.transactions);
        const scopeTimer = scheduled.find(
          ({ instanceId }) => instanceId === aborted,
        );
        assert.ok(scopeTimer);
        yield* first.close;
        yield* Effect.promise(() => db.close());
        db = yield* Effect.promise(() => openStorage(database));
        yield* TestClock.setTime(
          Math.max(timer.dueAt, messageTimer.dueAt, scopeTimer.dueAt) + 1,
        );
        const fire = (candidate: typeof timer) =>
          db.transactions.run((tx) => processTimer(tx, candidate));
        const accept = (key: string) =>
          db.transactions.run((tx) =>
            receiveMessage(
              tx,
              reviewer,
              messagePermissions(configuration.messageSenderGrants),
              body(key),
              new Set(),
            ),
          );
        const message = yield* accept("MESSAGE");
        assert.equal(message.status, "consumed");
        assert.equal(yield* fire(messageTimer), "ignored");
        assert.equal(yield* fire(timer), "fired");
        const late = yield* accept("TIMER");
        assert.equal(late.status, "late");
        assert.equal(late.instanceId, timerFirst);
        assert.equal(yield* fire(scopeTimer), "fired");
        yield* Effect.promise(() => db.close());
        db = yield* Effect.promise(() => openStorage(database));
        const second = yield* startApp({
          ...configuration,
          transactions: db.transactions,
        });
        yield* Effect.promise(async () => {
          const admin = await signIn(second.origin, "admin");
          const supplier = await signIn(second.origin, "reviewer");
          const a = await details(admin, messageFirst);
          const b = await details(admin, timerFirst);
          assert.equal(a.data.confirmedOrderId, "MESSAGE");
          assert.equal(a.messageDispatches[0]?.resolution?.kind, "message");
          assert.equal(b.data.confirmedOrderId, undefined);
          assert.equal(b.messageDispatches[0]?.resolution?.kind, "timeout");
          assert.equal(b.messageDispatches[0]?.correlation, "TIMER");
          assert.deepEqual(
            b.userTasks.map(({ bpmnElementId }) => bpmnElementId),
            ["FollowUp"],
          );
          assert.equal(b.messageDispatches[0]?.reply?.status, "late");
          assert.equal(
            (
              await json<Receipt>(
                await supplier("POST", "/messages", body("TIMER")),
              )
            ).receiptId,
            late.receiptId,
          );
          await problem(
            await supplier("POST", "/messages", body("TIMER", "later-id")),
            409,
            "confirmation-already-received",
          );
          assert.equal(
            (
              await json<Receipt>(
                await supplier("GET", `/messages/${buffers.a.receiptId}`),
              )
            ).status,
            "cancelled",
          );
          await problem(
            await supplier("POST", "/messages", body("CANCEL", "after-abort")),
            409,
            "message-correlation-closed",
          );
          const waiting = (await details(admin, waitingToConfirm))
            .messageDispatches[0];
          assert.equal(waiting?.reply?.status, "buffered");
          assert.ok(waiting);
          await json(
            await admin(
              "POST",
              `/message-dispatches/${waiting.id}/acceptance`,
              { reference: "verified" },
            ),
          );
          const resolved = await details(admin, waitingToConfirm);
          assert.equal(resolved.data.confirmedOrderId, "BUFFER");
          assert.equal(
            resolved.messageDispatches[0]?.resolution?.kind,
            "message",
          );
          assert.equal(
            (
              await json<Receipt>(
                await supplier("GET", `/messages/${buffers.b.receiptId}`),
              )
            ).status,
            "consumed",
          );
        });
        assert.ok(
          (yield* loadTimers(db.transactions)).every(
            ({ instanceId }) => instanceId !== waitingToConfirm,
          ),
        );
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  }, 30000);
});

async function verifyReplyRecovery(
  context: TestContext,
  database: TestStorage,
  outcome: CommitOutcome,
  relay?: Awaited<ReturnType<typeof postgresCommitRelay>>,
) {
  let db = await openStorage(
    relay
      ? { kind: "postgres", connectionString: relay.connectionString }
      : database,
  );
  context.onTestFinished(() => db.close());
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(initialTime);
      const { reviewer, ...configuration } = yield* configureRace(
        db.transactions,
      );
      const first = yield* startApp({
        ...configuration,
        transactions: db.transactions,
      });
      const admin = yield* Effect.promise(() => signIn(first.origin, "admin"));
      const { modelId } = yield* deploy(admin, bpmn);
      const order = "RECOVERY";
      const { id } = yield* startOrder(admin, modelId, order);
      yield* awaitDispatch(admin, id, "accepted");
      const timer = (yield* loadTimers(db.transactions)).find(
        ({ instanceId }) => instanceId === id,
      );
      assert.ok(timer);
      yield* first.close;
      yield* TestClock.setTime(timer.dueAt);
      const readInstance = () =>
        db.transactions.run((tx) => getProcessInstance(tx, id));
      const beforeReply = yield* readInstance();
      assert.ok(beforeReply);

      const permissions = messagePermissions(configuration.messageSenderGrants);
      const receive = (tx: StorageTransaction) =>
        receiveMessage(tx, reviewer, permissions, body(order), new Set());
      let attemptedReceipt: string | undefined;
      const attempt = (tx: StorageTransaction) =>
        receive(tx).pipe(
          Effect.tap((receipt) =>
            Effect.sync(() => {
              assert.equal(receipt.status, "consumed");
              attemptedReceipt = receipt.receiptId;
            }),
          ),
        );
      const unknown = new CommitUnknown({
        cause: new PersistenceError("commit-unknown", "Injected reply outcome"),
      });
      const interrupted = relay
        ? db.transactions.run(attempt)
        : outcome === "committed"
          ? db.transactions
              .run(attempt)
              .pipe(Effect.andThen(Effect.fail(unknown)))
          : db.transactions.run((tx) =>
              attempt(tx).pipe(Effect.andThen(Effect.fail(unknown))),
            );
      relay?.interrupt(outcome);
      assert.ok((yield* Effect.flip(interrupted)) instanceof CommitUnknown);
      if (relay) assert.equal(relay.outcome(), outcome);
      assert.ok(attemptedReceipt);

      yield* Effect.promise(() => db.close());
      db = yield* Effect.promise(() => openStorage(database));
      const receiptId = attemptedReceipt;
      const persisted = yield* db.transactions.run((tx) =>
        readReceipt(tx, receiptId),
      );
      assert.equal(
        persisted?.receipt.status,
        outcome === "committed" ? "consumed" : undefined,
      );
      const afterRestart = yield* readInstance();
      assert.ok(afterRestart);
      if (outcome === "rolled-back")
        assert.deepEqual(afterRestart, beforeReply);
      else
        assert.notDeepEqual(
          afterRestart.workflowSnapshot,
          beforeReply.workflowSnapshot,
        );
      assert.equal(
        yield* db.transactions.run((tx) => processTimer(tx, timer)),
        outcome === "committed" ? "ignored" : "fired",
      );
      const beforeReplay = yield* readInstance();
      assert.ok(beforeReplay);
      const replay = yield* db.transactions.run(receive);
      assert.equal(replay.instanceId, id);
      if (outcome === "committed") {
        assert.equal(replay.status, "consumed");
        assert.equal(replay.receiptId, receiptId);
      } else {
        assert.equal(replay.status, "late");
        assert.notEqual(replay.receiptId, receiptId);
      }
      assert.deepEqual(yield* db.transactions.run(receive), replay);
      assert.equal(
        yield* db.transactions.run((tx) => processTimer(tx, timer)),
        "ignored",
      );
      assert.deepEqual(yield* readInstance(), beforeReplay);
      assert.ok(
        (yield* loadTimers(db.transactions)).every(
          ({ instanceId }) => instanceId !== id,
        ),
      );

      const second = yield* startApp({
        ...configuration,
        transactions: db.transactions,
      });
      const restartedAdmin = yield* Effect.promise(() =>
        signIn(second.origin, "admin"),
      );
      const resolved = yield* Effect.promise(() => details(restartedAdmin, id));
      assert.equal(resolved.messageDispatches.length, 1);
      assert.equal(resolved.messageDispatches[0]?.reply?.status, replay.status);
      assert.equal(
        resolved.messageDispatches[0]?.resolution?.kind,
        outcome === "committed" ? "message" : "timeout",
      );
      assert.equal(
        resolved.data.confirmedOrderId,
        outcome === "committed" ? order : undefined,
      );
      assert.deepEqual(
        resolved.userTasks.map(({ bpmnElementId }) => bpmnElementId),
        outcome === "committed" ? [] : ["FollowUp"],
      );
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  );
}

const commitOutcomes: readonly CommitOutcome[] = ["committed", "rolled-back"];

durableStorageSuite("unknown reply commit", (storage) => {
  for (const outcome of commitOutcomes) {
    test(`recovers and replays the same reply after an injected ${outcome} outcome`, async (t) => {
      await verifyReplyRecovery(t, await storage(t), outcome);
    });
  }
});

for (const outcome of commitOutcomes) {
  test.skipIf(!postgresUrl || !isLoopbackPostgres(postgresUrl))(
    `recovers and replays the same reply after a lost PostgreSQL commit response (${outcome})`,
    async (t) => {
      const database = await postgresStorage(t);
      const relay = await postgresCommitRelay(t, database.connectionString);
      await verifyReplyRecovery(t, database, outcome, relay);
    },
  );
}
