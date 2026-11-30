import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  openSqlite as openLegacySqlite,
  PersistenceError,
} from "@getriebe/persistence";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { test, vi } from "vitest";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  durableStorageSuite,
  sqliteStorage,
} from "../../server-test/support/storage-fixture.ts";
import { orderApprovalXml } from "../../server-test/support/workflow-fixtures.ts";
import { getriebeOpenApi, makeServer } from "../src/index.ts";
import {
  getProcessInstance,
  saveProcessInstance,
} from "../src/instances/repository.ts";
import { processTimer } from "../src/instances/timer-worker.ts";
import type { StoredTimer } from "../src/persistence/timers.ts";
import {
  CommitUnknown,
  type StorageFailure,
  StorageUnavailable,
  type TransactionService,
} from "../src/persistence/transactions.ts";
import { getTask, type UserTask } from "../src/worklist/repository.ts";
import { openStorage } from "./fixture.ts";

const startTime = 1_800_000_000_000;
const date = (time: number) => new Date(time).toISOString();
const language =
  "https://tokenjanitor.github.io/getriebe/languages/expression/v1";

function timedOrder(duration = "PT0.5S", senior = "seniorReview") {
  return orderApprovalXml
    .replace("<definitions ", `<definitions expressionLanguage="${language}" `)
    .replace(
      '<resource id="reviewer"/>',
      '<resource id="reviewer"/><resource id="requester"/>',
    )
    .replace(
      "</process>",
      `
      <boundaryEvent id="reviewDeadline" attachedToRef="review">
        <timerEventDefinition><timeDuration>"${duration}"</timeDuration></timerEventDefinition>
      </boundaryEvent>
      <userTask id="${senior}"><potentialOwner><resourceRef>requester</resourceRef></potentialOwner></userTask>
      <endEvent id="escalated"/>
      <sequenceFlow id="timeout" sourceRef="reviewDeadline" targetRef="${senior}"/>
      <sequenceFlow id="seniorEnd" sourceRef="${senior}" targetRef="escalated"/>
    </process>`,
    );
}

const app = Effect.fn("TimerTest.app")(function* (
  transactions: TransactionService,
) {
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const server = yield* Scope.provide(makeServer({ transactions }), scope);
  const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
  return { origin, close: Scope.close(scope, Exit.void) };
});

type TaskView = {
  id: string;
  bpmnElementId: string;
  state: string;
  dueAt?: string;
  actions: readonly string[];
  currentAttempt?: { id: string };
};

async function users(origin: string) {
  const [admin, reviewer, requester] = await Promise.all([
    signIn(origin, "admin"),
    signIn(origin, "reviewer"),
    signIn(origin, "requester"),
  ]);
  const { features } = await json<{
    features: { id: string; status: string }[];
  }>(await admin("GET", "/capabilities"));
  assert.equal(
    features.find(({ id }) => id === "boundary-timer")?.status,
    "supported",
  );
  return { admin, reviewer, requester };
}

async function deploy(admin: HttpClient, xml = timedOrder()) {
  return await json<{ modelId: string; versionId: string }>(
    await admin("POST", "/deployments", xml),
    201,
  );
}

async function worklist(actor: HttpClient, id: string) {
  return (
    await json<{ items: TaskView[] }>(
      await actor("GET", `/worklist?instanceId=${id}`),
    )
  ).items;
}

async function start(
  clients: Awaited<ReturnType<typeof users>>,
  model: Awaited<ReturnType<typeof deploy>>,
) {
  const { id } = await json<{ id: string }>(
    await clients.requester("POST", `/models/${model.modelId}/instances`, {
      versionId: model.versionId,
      data: { amount: "23" },
    }),
    201,
  );
  const [task] = await worklist(clients.reviewer, id);
  assert.ok(task);
  const path = `/tasks/${task.id}`;
  const { currentAttempt } = await json<TaskView>(
    await clients.reviewer("GET", path),
  );
  assert.ok(currentAttempt);
  return { id, task, path, attemptId: currentAttempt.id };
}

function waitForTask(
  store: TransactionService,
  id: string,
  state: UserTask["state"],
) {
  return Effect.promise(() =>
    vi.waitFor(
      async () => {
        const task = await Effect.runPromise(
          store.run((tx) => getTask(tx, id)),
        );
        assert.equal(task?.state, state);
        return task;
      },
      { timeout: 5_000 },
    ),
  );
}

function indexed(store: TransactionService) {
  return store.run((tx) => {
    assert.ok(tx.timers);
    return tx.timers.list(Number.MAX_SAFE_INTEGER, 64);
  });
}

function completion(attemptId: string) {
  return { attemptId, result: { approved: true } };
}

type Fault = {
  readonly kind:
    | "temporary-unavailable"
    | "unconfirmed-applied"
    | "unconfirmed-aborted";
  readonly timer: StoredTimer;
  changes: number;
  remaining: number;
  readback?: "open" | "settled";
};

function faultInjection(store: TransactionService) {
  const faults = new Map<string, Fault>();
  const unknown = new CommitUnknown({
    cause: new PersistenceError(
      "commit-unknown",
      "Injected loss of commit acknowledgement",
    ),
  });
  const unavailable = new StorageUnavailable({
    cause: new PersistenceError(
      "unavailable",
      "Injected timer transaction failure",
    ),
  });
  const transactions: TransactionService = {
    run(work) {
      return Effect.suspend(() => {
        let loseAcknowledgement = false;
        return store
          .run((tx) => {
            const timers = tx.timers;
            assert.ok(timers);
            return work({
              ...tx,
              timers: {
                ...timers,
                get: (instanceId, activityId) =>
                  timers.get(instanceId, activityId).pipe(
                    Effect.tap((stored) =>
                      Effect.sync(() => {
                        const fault = faults.get(instanceId);
                        if (
                          fault !== undefined &&
                          fault.kind !== "temporary-unavailable" &&
                          fault.changes === 1 &&
                          fault.readback === undefined &&
                          activityId === fault.timer.activityId
                        )
                          fault.readback =
                            stored === undefined ? "settled" : "open";
                      }),
                    ),
                  ),
                remove: (instanceId, activityId) =>
                  timers.remove(instanceId, activityId).pipe(
                    Effect.flatMap((): Effect.Effect<void, StorageFailure> => {
                      const fault = faults.get(instanceId);
                      if (
                        fault === undefined ||
                        fault.remaining === 0 ||
                        fault.timer.activityId !== activityId
                      )
                        return Effect.void;
                      fault.remaining--;
                      fault.changes++;
                      if (fault.kind === "temporary-unavailable")
                        return Effect.fail(unavailable);
                      if (fault.kind === "unconfirmed-aborted")
                        return Effect.fail(unknown);
                      loseAcknowledgement = true;
                      return Effect.void;
                    }),
                  ),
              },
            });
          })
          .pipe(
            Effect.flatMap((result) =>
              loseAcknowledgement
                ? Effect.fail(unknown)
                : Effect.succeed(result),
            ),
          );
      });
    },
  };
  return {
    transactions,
    arm(timer: StoredTimer, kind: Fault["kind"], remaining = 1) {
      const fault: Fault = { timer, kind, remaining, changes: 0 };
      faults.set(timer.instanceId, fault);
      return fault;
    },
  };
}

durableStorageSuite("Interrupting User Task deadlines", (storage) => {
  test("completion at or after due time can win before the timer and invalidates its indexed occurrence", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    const transactions: TransactionService = {
      run: (work) =>
        store.transactions.run((tx) => {
          assert.ok(tx.timers);
          return work({
            ...tx,
            timers: { ...tx.timers, list: () => Effect.succeed([]) },
          });
        }),
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime);
        const running = yield* app(transactions);
        const clients = yield* Effect.promise(() => users(running.origin));
        const order = yield* Effect.promise(async () =>
          start(clients, await deploy(clients.admin)),
        );
        assert.equal(order.task.dueAt, date(startTime + 500));
        const [candidate] = yield* indexed(store.transactions);
        assert.ok(candidate);
        yield* TestClock.adjust(499);
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, candidate)),
          "ignored",
        );
        yield* Effect.promise(async () => {
          assert.equal(
            (
              await json<TaskView>(
                await clients.reviewer("POST", `${order.path}/claim`),
              )
            ).dueAt,
            order.task.dueAt,
          );
          assert.equal(
            (
              await json<TaskView>(
                await clients.reviewer("POST", `${order.path}/release`),
              )
            ).dueAt,
            order.task.dueAt,
          );
          await json(await clients.reviewer("POST", `${order.path}/claim`));
          const { user } = await json<{ user: { id: string } }>(
            await clients.reviewer("GET", "/profile"),
          );
          await json(
            await clients.admin("PUT", `/users/${user.id}/roles`, {
              roles: [],
            }),
          );
          assert.equal(
            (await json<TaskView>(await clients.reviewer("GET", order.path)))
              .dueAt,
            order.task.dueAt,
          );
          await json(
            await clients.admin("PUT", `/users/${user.id}/roles`, {
              roles: ["reviewer"],
            }),
          );
          await json(await clients.reviewer("POST", `${order.path}/claim`));
        });
        yield* store.transactions.run((tx) =>
          Effect.gen(function* () {
            const record = yield* getProcessInstance(tx, order.id);
            assert.ok(record);
            yield* saveProcessInstance(tx, {
              ...record,
              dataVersion: record.dataVersion + 1,
            });
          }),
        );
        const refreshed = yield* Effect.promise(async () => {
          await problem(
            await clients.reviewer(
              "POST",
              `${order.path}/complete`,
              completion(order.attemptId),
            ),
            409,
            "data-conflict",
          );
          const next = await json<{ id: string }>(
            await clients.reviewer("POST", `${order.path}/attempts`),
            201,
          );
          assert.notEqual(next.id, order.attemptId);
          assert.equal(
            (await json<TaskView>(await clients.reviewer("GET", order.path)))
              .dueAt,
            order.task.dueAt,
          );
          return next;
        });
        yield* TestClock.adjust(2);
        yield* Effect.promise(async () => {
          const result = await json<TaskView>(
            await clients.reviewer(
              "POST",
              `${order.path}/complete`,
              completion(refreshed.id),
            ),
          );
          assert.equal(result.state, "completed");
          assert.equal(result.dueAt, order.task.dueAt);
          assert.deepEqual(await worklist(clients.requester, order.id), []);
        });
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, candidate)),
          "ignored",
        );
        assert.deepEqual(yield* indexed(store.transactions), []);
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  });

  test("restart before and after due time retains pinned version and processes the backlog atomically", async (t) => {
    const options = await storage(t);
    let store = await openStorage(options);
    t.onTestFinished(() => store.close());
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime);
        const first = yield* app(store.transactions);
        const clients = yield* Effect.promise(() => users(first.origin));
        const v1 = yield* Effect.promise(() => deploy(clients.admin));
        const original = yield* Effect.promise(() => start(clients, v1));
        yield* Effect.promise(async () =>
          json(await clients.reviewer("POST", `${original.path}/claim`)),
        );
        const v2 = yield* Effect.promise(() =>
          deploy(clients.admin, timedOrder("PT2S", "seniorV2")),
        );
        assert.equal(v2.modelId, v1.modelId);
        assert.notEqual(v2.versionId, v1.versionId);
        const fresh = yield* Effect.promise(() => start(clients, v2));
        assert.equal(fresh.task.dueAt, date(startTime + 2_000));
        yield* first.close;
        yield* Effect.promise(store.close);

        yield* TestClock.adjust(499);
        store = yield* Effect.promise(() => openStorage(options));
        const second = yield* app(store.transactions);
        assert.equal(
          (yield* store.transactions.run((tx) => getTask(tx, original.task.id)))
            ?.state,
          "open",
        );
        yield* second.close;
        yield* Effect.promise(store.close);
        yield* TestClock.adjust(1);

        store = yield* Effect.promise(() => openStorage(options));
        const third = yield* app(store.transactions);
        yield* waitForTask(store.transactions, original.task.id, "withdrawn");
        const restored = yield* Effect.promise(() => users(third.origin));
        yield* Effect.promise(async () => {
          const tasks = await worklist(restored.requester, original.id);
          assert.deepEqual(
            tasks.map(({ bpmnElementId }) => bpmnElementId),
            ["seniorReview"],
          );
          assert.equal(
            await worklist(restored.reviewer, original.id).then(
              (items) => items.length,
            ),
            0,
          );
          assert.deepEqual(
            (await worklist(restored.reviewer, fresh.id)).map(
              ({ bpmnElementId }) => bpmnElementId,
            ),
            ["review"],
          );
          const task = await json<TaskView>(
            await restored.reviewer("GET", original.path),
          );
          assert.equal(task.state, "withdrawn");
          assert.deepEqual(task.actions, []);
          assert.equal(task.currentAttempt, undefined);
          await problem(
            await restored.reviewer(
              "POST",
              `${original.path}/complete`,
              completion(original.attemptId),
            ),
            409,
            "task-withdrawn",
          );
          for (const operation of ["claim", "release", "attempts"])
            await problem(
              await restored.reviewer("POST", `${original.path}/${operation}`),
              409,
              "task-withdrawn",
            );
          const attempt = await json<{ state: string; result?: unknown }>(
            await restored.reviewer(
              "GET",
              `${original.path}/attempts/${original.attemptId}`,
            ),
          );
          assert.equal(attempt.state, "withdrawn");
          assert.equal(attempt.result, undefined);
          const events = (
            await json<{ items: Record<string, unknown>[] }>(
              await restored.reviewer("GET", `${original.path}/history`),
            )
          ).items;
          assert.deepEqual(
            events.map(({ event }) => event),
            ["created", "claimed", "withdrawn"],
          );
          assert.deepEqual(events.at(-1), {
            sequence: 3,
            event: "withdrawn",
            origin: "system",
            taskId: original.task.id,
            activityId: (
              await Effect.runPromise(
                store.transactions.run((tx) => getTask(tx, original.task.id)),
              )
            )?.activityId,
            attemptId: original.attemptId,
            boundaryEventId: "reviewDeadline",
            dueAt: date(startTime + 500),
            at: date(startTime + 500),
          });
        });
        yield* TestClock.adjust(1_500);
        yield* waitForTask(store.transactions, fresh.task.id, "withdrawn");
        assert.deepEqual(
          yield* Effect.promise(async () =>
            (await worklist(restored.requester, fresh.id)).map(
              ({ bpmnElementId }) => bpmnElementId,
            ),
          ),
          ["seniorV2"],
        );
        yield* Effect.promise(async () => {
          await problem(
            await restored.reviewer("GET", fresh.path),
            404,
            "task-not-found",
          );
          await problem(
            await restored.reviewer(
              "POST",
              `${fresh.path}/complete`,
              completion(fresh.attemptId),
            ),
            404,
            "task-not-found",
          );
          const instance = await json<{ data: Record<string, string> }>(
            await restored.requester("GET", `/instances/${original.id}`),
          );
          assert.deepEqual(instance.data, { amount: "23" });
        });
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  });

  test("aborted and unconfirmed timer commits are resolved without starving other due tasks", async (t) => {
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    const faults = faultInjection(store.transactions);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime);
        const running = yield* app(faults.transactions);
        const clients = yield* Effect.promise(() => users(running.origin));
        const model = yield* Effect.promise(() => deploy(clients.admin));
        const orders = yield* Effect.promise(async () => {
          const result = [];
          for (let i = 0; i < 34; i++) result.push(await start(clients, model));
          return result;
        });
        const candidates = yield* indexed(store.transactions);
        const [blocked, aborted, applied] = candidates;
        const healthy = candidates.at(-1);
        assert.ok(
          blocked?.kind !== "workflow" &&
            blocked &&
            aborted?.kind !== "workflow" &&
            aborted &&
            applied?.kind !== "workflow" &&
            applied &&
            healthy?.kind !== "workflow" &&
            healthy,
        );
        const stuck = faults.arm(blocked, "temporary-unavailable", 100);
        const lostAbort = faults.arm(aborted, "unconfirmed-aborted");
        const lostCommit = faults.arm(applied, "unconfirmed-applied");
        yield* TestClock.adjust(500);
        yield* waitForTask(store.transactions, healthy.taskId, "withdrawn");
        yield* Effect.promise(() =>
          vi.waitFor(() => {
            assert.equal(lostAbort.readback, "open");
            assert.equal(lostCommit.readback, "settled");
          }),
        );
        yield* waitForTask(store.transactions, applied.taskId, "withdrawn");
        assert.equal(
          (yield* store.transactions.run((tx) => getTask(tx, aborted.taskId)))
            ?.state,
          "open",
        );
        assert.equal(
          (yield* store.transactions.run((tx) => getTask(tx, blocked.taskId)))
            ?.state,
          "open",
        );
        assert.deepEqual(
          (yield* indexed(store.transactions)).map(({ taskId }) => taskId),
          [blocked.taskId, aborted.taskId],
        );
        const blockedOrder = orders.find(({ id }) => id === blocked.instanceId);
        assert.ok(blockedOrder);
        assert.deepEqual(
          yield* Effect.promise(() =>
            worklist(clients.requester, blockedOrder.id),
          ),
          [],
        );

        yield* TestClock.adjust(1_000);
        yield* waitForTask(store.transactions, aborted.taskId, "withdrawn");
        assert.ok(stuck.changes >= 2);
        stuck.remaining = 0;
        yield* TestClock.adjust(1_000);
        yield* waitForTask(store.transactions, blocked.taskId, "withdrawn");
        assert.deepEqual(yield* indexed(store.transactions), []);
        for (const order of orders) {
          const task = yield* store.transactions.run((tx) =>
            getTask(tx, order.task.id),
          );
          assert.deepEqual(
            task?.history.map(({ event }) => event),
            ["created", "withdrawn"],
          );
          assert.deepEqual(
            yield* Effect.promise(async () =>
              (await worklist(clients.requester, order.id)).map(
                ({ bpmnElementId }) => bpmnElementId,
              ),
            ),
            ["seniorReview"],
          );
        }
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  });
});

durableStorageSuite("Non-interrupting User Task reminders", (storage) => {
  test("fires once while the same attempt stays usable and the separate branch can wait", async (t) => {
    const xml = await readFile(
      new URL(
        "../../../packages/bpmn/fixtures/non-interrupting-timer.bpmn",
        import.meta.url,
      ),
      "utf8",
    );
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    const transactions: TransactionService = {
      run: (work) =>
        store.transactions.run((tx) => {
          assert.ok(tx.timers);
          return work({
            ...tx,
            timers: { ...tx.timers, list: () => Effect.succeed([]) },
          });
        }),
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime);
        const running = yield* app(transactions);
        const clients = yield* Effect.promise(() => users(running.origin));
        const model = yield* Effect.promise(() => deploy(clients.admin, xml));
        const orders = yield* Effect.promise(async () => {
          async function open() {
            const { id } = await json<{ id: string }>(
              await clients.requester(
                "POST",
                `/models/${model.modelId}/instances`,
                {
                  versionId: model.versionId,
                  data: {},
                },
              ),
              201,
            );
            const [task] = await worklist(clients.reviewer, id);
            assert.ok(task);
            assert.equal(task.dueAt, undefined);
            const path = `/tasks/${task.id}`;
            await json(await clients.reviewer("POST", `${path}/claim`));
            await json(await clients.reviewer("POST", `${path}/release`));
            const claimed = await json<TaskView>(
              await clients.reviewer("POST", `${path}/claim`),
            );
            assert.ok(claimed.currentAttempt);
            return { id, path, task, attemptId: claimed.currentAttempt.id };
          }
          return [await open(), await open()] as const;
        });
        const [first, second] = orders;
        assert.ok(first && second);
        const timers = yield* indexed(store.transactions);
        const firstTimer = timers.find(
          ({ instanceId }) => instanceId === first.id,
        );
        const secondTimer = timers.find(
          ({ instanceId }) => instanceId === second.id,
        );
        assert.ok(firstTimer && secondTimer);
        assert.equal(firstTimer.dueAt, startTime + 500);
        const persisted = yield* store.transactions.run((tx) =>
          getTask(tx, first.task.id),
        );
        assert.equal(persisted?.activityId, firstTimer.activityId);
        assert.equal(persisted?.versionId, model.versionId);
        yield* TestClock.adjust(250);
        yield* store.transactions.run((tx) =>
          Effect.gen(function* () {
            const record = yield* getProcessInstance(tx, first.id);
            assert.ok(record);
            yield* saveProcessInstance(tx, {
              ...record,
              dataVersion: record.dataVersion + 1,
              fieldVersions: { approved: record.dataVersion + 1 },
            });
          }),
        );

        function complete(order: typeof first, attemptId = order.attemptId) {
          return clients.reviewer("POST", `${order.path}/complete`, {
            attemptId,
            result: { approved: true },
          });
        }
        const refreshed = yield* Effect.promise(async () => {
          await problem(await complete(first), 409, "data-conflict");
          return json<{ id: string }>(
            await clients.reviewer("POST", `${first.path}/attempts`),
            201,
          );
        });
        assert.notEqual(refreshed.id, first.attemptId);
        assert.deepEqual(yield* indexed(store.transactions), timers);
        yield* TestClock.adjust(250);
        yield* Effect.promise(async () => {
          await json(await complete(first, refreshed.id));
        });
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, firstTimer)),
          "ignored",
        );
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, secondTimer)),
          "fired",
        );
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, secondTimer)),
          "ignored",
        );
        assert.deepEqual(yield* indexed(store.transactions), []);

        yield* Effect.promise(async () => {
          assert.deepEqual(await worklist(clients.requester, first.id), []);
          const stillOpen = await json<TaskView>(
            await clients.reviewer("GET", second.path),
          );
          assert.equal(stillOpen.id, second.task.id);
          assert.equal(stillOpen.state, "open");
          assert.equal(stillOpen.dueAt, undefined);
          assert.equal(stillOpen.currentAttempt?.id, second.attemptId);
          const [reminder, ...extra] = await worklist(
            clients.requester,
            second.id,
          );
          assert.ok(reminder);
          assert.equal(reminder.bpmnElementId, "sendReminder");
          assert.deepEqual(extra, []);
          await json(await complete(second));
          const instancePath = `/instances/${second.id}`;
          const status = async () =>
            (
              await json<{ status: string }>(
                await clients.admin("GET", instancePath),
              )
            ).status;
          assert.equal(await status(), "active");
          const reminderPath = `/tasks/${reminder.id}`;
          const claimed = await json<TaskView>(
            await clients.requester("POST", `${reminderPath}/claim`),
          );
          assert.ok(claimed.currentAttempt);
          await json(
            await clients.requester("POST", `${reminderPath}/complete`, {
              attemptId: claimed.currentAttempt.id,
              result: {},
            }),
          );
          assert.equal(await status(), "completed");
        });
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  });

  test("a Sequence Flow revisit schedules a fresh reminder and ignores the old activation", async (t) => {
    const fixture = await readFile(
      new URL(
        "../../../packages/bpmn/fixtures/non-interrupting-timer.bpmn",
        import.meta.url,
      ),
      "utf8",
    );
    const xml = fixture
      .replace(
        "targetNamespace=",
        `expressionLanguage="${language}" targetNamespace=`,
      )
      .replace(
        '<bpmn:startEvent id="start" />',
        '<bpmn:startEvent id="start" /><bpmn:exclusiveGateway id="entry"/><bpmn:exclusiveGateway id="repeat" default="finish"/>',
      )
      .replace(
        'sourceRef="start" targetRef="review"',
        'sourceRef="start" targetRef="entry"',
      )
      .replace(
        'sourceRef="review" targetRef="done"',
        'sourceRef="review" targetRef="repeat"',
      )
      .replace(
        "</bpmn:process>",
        `
        <bpmn:sequenceFlow id="activate" sourceRef="entry" targetRef="review"/>
        <bpmn:sequenceFlow id="again" sourceRef="repeat" targetRef="entry">
          <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">approved</bpmn:conditionExpression>
        </bpmn:sequenceFlow>
        <bpmn:sequenceFlow id="finish" sourceRef="repeat" targetRef="done"/>
      </bpmn:process>`,
      );
    const store = await openStorage(await storage(t));
    t.onTestFinished(store.close);
    const transactions: TransactionService = {
      run: (work) =>
        store.transactions.run((tx) => {
          assert.ok(tx.timers);
          return work({
            ...tx,
            timers: { ...tx.timers, list: () => Effect.succeed([]) },
          });
        }),
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime);
        const running = yield* app(transactions);
        const clients = yield* Effect.promise(() => users(running.origin));
        const model = yield* Effect.promise(() => deploy(clients.admin, xml));
        const id = yield* Effect.promise(
          async () =>
            (
              await json<{ id: string }>(
                await clients.requester(
                  "POST",
                  `/models/${model.modelId}/instances`,
                  {
                    versionId: model.versionId,
                    data: {},
                  },
                ),
                201,
              )
            ).id,
        );
        const [first] = yield* indexed(store.transactions);
        assert.ok(first);
        assert.equal(first.dueAt, startTime + 500);
        yield* TestClock.adjust(500);
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, first)),
          "fired",
        );
        const complete = async (
          actor: HttpClient,
          id: string,
          result: Record<string, boolean>,
        ) => {
          const taskPath = `/tasks/${id}`;
          const task = await json<TaskView>(
            await actor("POST", `${taskPath}/claim`),
          );
          assert.ok(task.currentAttempt);
          await json(
            await actor("POST", `${taskPath}/complete`, {
              attemptId: task.currentAttempt.id,
              result,
            }),
          );
        };
        yield* Effect.promise(async () => {
          const [sideTask] = await worklist(clients.requester, id);
          assert.ok(sideTask && first.taskId);
          await complete(clients.requester, sideTask.id, {});
          await complete(clients.reviewer, first.taskId, { approved: true });
        });
        const [second] = yield* indexed(store.transactions);
        assert.ok(second);
        assert.notEqual(second.activityId, first.activityId);
        assert.notEqual(second.taskId, first.taskId);
        assert.equal(second.dueAt, startTime + 1_000);
        yield* TestClock.adjust(500);
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, first)),
          "ignored",
        );
        assert.equal(
          yield* store.transactions.run((tx) => processTimer(tx, second)),
          "fired",
        );
        const history = yield* Effect.promise(
          async () =>
            (
              await json<{
                reminderHistory: readonly { activityId: string }[];
              }>(await clients.admin("GET", `/instances/${id}`))
            ).reminderHistory,
        );
        assert.deepEqual(
          history.map(({ activityId }) => activityId),
          [first.activityId, second.activityId],
        );
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  });
});

test("OpenAPI includes due time and withdrawal in the worklist contract", () => {
  const spec = getriebeOpenApi();
  for (const route of [
    "/api/v1/worklist",
    "/api/v1/tasks/{taskId}",
    "/api/v1/tasks/{taskId}/history",
    "/api/v1/tasks/{taskId}/attempts/{attemptId}",
  ]) {
    const contract = JSON.stringify(spec.paths[route]);
    assert.match(contract, /withdrawn/u, route);
    if (!route.includes("attemptId")) assert.match(contract, /dueAt/u, route);
  }
});

test("both packaged order examples deploy and route to the correct reviewer", async (t) => {
  const options = await sqliteStorage(t);
  const { transactions, close } = await openStorage(options);
  t.onTestFinished(close);
  const models = await Promise.all([
    readFile(
      new URL("../examples/order-approval-with-deadline.bpmn", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../examples/order-approval-deadline-demo.bpmn", import.meta.url),
      "utf8",
    ),
  ]);
  const [business, demo] = models;
  assert.ok(business && demo);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startTime);
      const running = yield* app(transactions);
      const clients = yield* Effect.promise(() => users(running.origin));
      const senior = yield* Effect.promise(async () => {
        await json(
          await clients.admin("POST", "/roles", {
            key: "senior-reviewer",
            name: "Senior reviewer",
          }),
          201,
        );
        await json(
          await clients.admin("POST", "/users", {
            username: "senior-reviewer",
            password: "senior-reviewer",
            roles: ["senior-reviewer"],
          }),
          201,
        );
        return await signIn(running.origin, "senior-reviewer");
      });
      const regular = yield* Effect.promise(async () =>
        start(clients, await deploy(clients.admin, business)),
      );
      const short = yield* Effect.promise(async () =>
        start(clients, await deploy(clients.admin, demo)),
      );
      assert.equal(regular.task.dueAt, date(startTime + 48 * 60 * 60 * 1_000));
      assert.equal(short.task.dueAt, date(startTime + 60_000));
      yield* Effect.promise(async () => {
        await json(await clients.reviewer("POST", `${regular.path}/claim`));
        const completed = await json<TaskView>(
          await clients.reviewer(
            "POST",
            `${regular.path}/complete`,
            completion(regular.attemptId),
          ),
        );
        assert.equal(completed.state, "completed");
        assert.deepEqual(await worklist(senior, regular.id), []);
        await json(await clients.reviewer("POST", `${short.path}/claim`));
      });
      yield* TestClock.adjust(59_999);
      assert.deepEqual(
        yield* Effect.promise(() => worklist(senior, short.id)),
        [],
      );
      yield* TestClock.adjust(1);
      yield* waitForTask(transactions, short.task.id, "withdrawn");
      yield* Effect.promise(async () => {
        assert.deepEqual(await worklist(clients.reviewer, short.id), []);
        const [seniorTask] = await worklist(senior, short.id);
        assert.equal(seniorTask?.bpmnElementId, "seniorReview");
        const taskPath = `/tasks/${seniorTask.id}`;
        const claimed = await json<TaskView>(
          await senior("POST", `${taskPath}/claim`),
        );
        assert.ok(claimed.currentAttempt);
        const completed = await json<TaskView>(
          await senior(
            "POST",
            `${taskPath}/complete`,
            completion(claimed.currentAttempt.id),
          ),
        );
        assert.equal(completed.state, "completed");
        const process = await json<{
          status: string;
          data: Record<string, unknown>;
        }>(await clients.requester("GET", `/instances/${short.id}`));
        assert.equal(process.status, "completed");
        assert.equal(process.data.approved, true);
      });
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  );
});

test("an existing record-store database keeps its original capabilities", async (t) => {
  const options = await sqliteStorage(t);
  const legacy = await openLegacySqlite({ path: options.path });
  await legacy.close();
  const { transactions, close } = await openStorage(options);
  t.onTestFinished(close);
  await Effect.runPromise(
    Effect.gen(function* () {
      const running = yield* app(transactions);
      yield* Effect.promise(async () => {
        const admin = await signIn(running.origin, "admin");
        const { features } = await json<{
          features: { id: string; status: string }[];
        }>(await admin("GET", "/capabilities"));
        assert.equal(
          features.find(({ id }) => id === "boundary-timer")?.status,
          "unsupported",
        );
        await problem(
          await admin("POST", "/deployments", timedOrder()),
          422,
          "invalid-model",
        );
        await deploy(admin, orderApprovalXml);
      });
    }).pipe(Effect.scoped),
  );
});

test("an unrepresentable due time returns a problem without publishing a task", async (t) => {
  const { transactions, close } = await openStorage({
    kind: "sqlite",
    path: ":memory:",
  });
  t.onTestFinished(close);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startTime);
      const running = yield* app(transactions);
      const { admin, reviewer, requester } = yield* Effect.promise(() =>
        users(running.origin),
      );
      yield* Effect.promise(async () => {
        const model = await deploy(
          admin,
          timedOrder("P3652058DT23H59M59.999S"),
        );
        await problem(
          await requester("POST", `/models/${model.modelId}/instances`, {
            versionId: model.versionId,
            data: { amount: "23" },
          }),
          422,
          "task-deadline-out-of-range",
        );
        const { items } = await json<{ items: TaskView[] }>(
          await reviewer("GET", "/worklist"),
        );
        assert.deepEqual(items, []);
      });
      assert.deepEqual(yield* indexed(transactions), []);
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  );
});
