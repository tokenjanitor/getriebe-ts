import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Deferred, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { test, vi } from "vitest";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import {
  openParallelOrder,
  setupParallelReviewers,
} from "../../server-test/support/parallel-order.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { makeServer } from "../src/index.ts";
import type { ReminderEvent } from "../src/instances/repository.ts";
import { processTimer } from "../src/instances/timer-worker.ts";
import type { TransactionService } from "../src/persistence/transactions.ts";
import {
  defineEffectServiceHandler,
  type ServiceHandler,
} from "../src/services/handlers.ts";
import { openStorage } from "./fixture.ts";

const xml = readFileSync(
  new URL(
    "../../../packages/bpmn/fixtures/confirmation-reminder.bpmn",
    import.meta.url,
  ),
  "utf8",
);
const escalationXml = xml.replace(
  "</bpmn:subProcess>",
  `</bpmn:subProcess>
    <bpmn:boundaryEvent id="confirmationDeadline" attachedToRef="confirmation" cancelActivity="true">
      <bpmn:timerEventDefinition>
        <bpmn:timeDuration xsi:type="bpmn:tFormalExpression">"PT1M"</bpmn:timeDuration>
      </bpmn:timerEventDefinition>
    </bpmn:boundaryEvent>
    <bpmn:userTask id="seniorSignOff">
      <bpmn:potentialOwner><bpmn:resourceRef>reviewer</bpmn:resourceRef></bpmn:potentialOwner>
    </bpmn:userTask>
    <bpmn:endEvent id="escalated" />
    <bpmn:sequenceFlow id="toSenior" sourceRef="confirmationDeadline" targetRef="seniorSignOff" />
    <bpmn:sequenceFlow id="finishSenior" sourceRef="seniorSignOff" targetRef="escalated" />
  `,
);

function withBoundaryReminder(source: string) {
  return source
    .replace(/\s*<bpmn:parallelGateway id="split"[^>]*\/>/u, "")
    .replace(
      /\s*<bpmn:sequenceFlow id="(?:openConfirmation|openTimer)"[^>]*\/>/gu,
      "",
    )
    .replace(
      'sourceRef="scopeStart" targetRef="split"',
      'sourceRef="scopeStart" targetRef="confirm"',
    )
    .replace(
      '<bpmn:intermediateCatchEvent id="reminderTimer" name="Wait 30 seconds">',
      '<bpmn:boundaryEvent id="reminderTimer" attachedToRef="confirm" cancelActivity="false">',
    )
    .replace("</bpmn:intermediateCatchEvent>", "</bpmn:boundaryEvent>");
}

const startTime = 1_800_000_000_000;
const due = startTime + 30_000;

const app = Effect.fn("ReminderTest.app")(function* (
  transactions: TransactionService,
  handler: ServiceHandler,
  handlerName = "send-reminder",
) {
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const server = yield* Scope.provide(
    makeServer({
      transactions,
      serviceHandlers: new Map([[handlerName, handler]]),
    }),
    scope,
  );
  const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
  return { origin, close: Scope.close(scope, Exit.void) };
});

interface Task {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly dueAt?: string;
  readonly scopePath?: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
  }[];
}
interface Details {
  readonly status: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly userTasks: readonly Task[];
  readonly reminderHistory?: readonly ReminderEvent[];
  readonly serviceTasks: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
    readonly state: string;
    readonly scopePath: Task["scopePath"];
    readonly attempts: readonly {
      readonly terminateEventId?: string;
      readonly boundaryEventId?: string;
    }[];
  }[];
}

async function claim(actor: HttpClient, task: Task) {
  const { currentAttempt } = await json<{ currentAttempt: { id: string } }>(
    await actor("POST", `/tasks/${task.id}/claim`),
  );
  return currentAttempt.id;
}

async function complete(actor: HttpClient, task: Task, attemptId?: string) {
  await json(
    await actor("POST", `/tasks/${task.id}/complete`, {
      attemptId: attemptId ?? (await claim(actor, task)),
      result: {},
    }),
  );
}

function details(admin: HttpClient, id: string) {
  return admin("GET", `/instances/${id}`).then((response) =>
    json<Details>(response),
  );
}

function indexed(transactions: TransactionService) {
  return transactions.run((tx) => {
    assert.ok(tx.timers);
    return tx.timers.list(Number.MAX_SAFE_INTEGER, 64);
  });
}

for (const boundary of [false, true]) {
  durableStorageSuite(
    boundary ? "Boundary reminders" : "Confirmation reminders",
    (storage) => {
      test.for(["early", "sent", "running"] as const)(
        "continues once after confirmation with reminder %s",
        async (mode, t) => {
          const options = await storage(t);
          let store = await openStorage(options);
          t.onTestFinished(() => store.close());
          await Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(startTime);
              const gate = yield* Deferred.make<void>();
              let invocations = 0;
              const handler = defineEffectServiceHandler(
                { inputs: {}, outputs: { sent: "boolean" } },
                () =>
                  Effect.gen(function* () {
                    invocations++;
                    yield* Deferred.await(gate);
                    return { sent: { kind: "boolean", value: true } } as const;
                  }),
              );
              if (mode !== "running") yield* Deferred.succeed(gate, undefined);
              const first = yield* app(store.transactions, handler);
              const initial = yield* Effect.promise(async () => {
                const admin = await signIn(first.origin, "admin");
                const requester = await signIn(first.origin, "requester");
                const model = await json<{
                  modelId: string;
                  versionId: string;
                }>(
                  await admin(
                    "POST",
                    "/deployments",
                    boundary ? withBoundaryReminder(xml) : xml,
                  ),
                  201,
                );
                const { id } = await json<{ id: string }>(
                  await requester(
                    "POST",
                    `/models/${model.modelId}/instances`,
                    {
                      versionId: model.versionId,
                      data: {},
                    },
                  ),
                  201,
                );
                const { userTasks, serviceTasks } = await details(admin, id);
                const [confirmation] = userTasks;
                assert.ok(confirmation);
                assert.equal(confirmation.bpmnElementId, "confirm");
                assert.equal(
                  confirmation.scopePath?.[0]?.bpmnElementId,
                  "confirmation",
                );
                assert.deepEqual(serviceTasks, []);
                return { id, confirmation, versionId: model.versionId };
              });
              const [candidate] = yield* indexed(store.transactions);
              assert.ok(candidate);
              if (boundary)
                assert.equal(candidate.taskId, initial.confirmation.id);
              else {
                assert.equal(candidate.kind, "workflow");
                assert.equal(
                  candidate.scopeExecutionId,
                  initial.confirmation.scopePath?.[0]?.id,
                );
              }
              assert.equal(candidate.dueAt, due);
              yield* TestClock.adjust(29_999);
              assert.equal(
                yield* store.transactions.run((tx) =>
                  processTimer(tx, candidate),
                ),
                "ignored",
              );
              assert.equal(invocations, 0);
              yield* first.close;
              yield* Effect.promise(store.close);

              if (mode !== "early") yield* TestClock.adjust(2);
              store = yield* Effect.promise(() => openStorage(options));
              const second = yield* app(store.transactions, handler);
              const { admin, reviewer } = yield* Effect.promise(async () => ({
                admin: await signIn(second.origin, "admin"),
                reviewer: await signIn(second.origin, "reviewer"),
              }));
              if (mode !== "early") {
                yield* Effect.promise(() =>
                  vi.waitFor(async () => {
                    const state = await details(admin, initial.id);
                    assert.deepEqual(state.userTasks, [initial.confirmation]);
                    const [reminder] = state.serviceTasks;
                    assert.equal(state.serviceTasks.length, 1);
                    assert.ok(reminder);
                    assert.equal(reminder.bpmnElementId, "sendReminder");
                    assert.equal(
                      reminder.state,
                      mode === "sent" ? "completed" : "running",
                    );
                    assert.deepEqual(
                      reminder.scopePath,
                      initial.confirmation.scopePath,
                    );
                    assert.equal(invocations, 1);
                  }),
                );
              }
              let activeAdmin = admin;
              let activeReviewer = reviewer;
              let activeServer = second;
              if (boundary && mode === "sent") {
                // Restart with the reminder already consumed and the same task still open.
                yield* second.close;
                yield* Effect.promise(store.close);
                store = yield* Effect.promise(() => openStorage(options));
                activeServer = yield* app(store.transactions, handler);
                activeAdmin = yield* Effect.promise(() =>
                  signIn(activeServer.origin, "admin"),
                );
                activeReviewer = yield* Effect.promise(() =>
                  signIn(activeServer.origin, "reviewer"),
                );
                assert.equal(
                  yield* store.transactions.run((tx) =>
                    processTimer(tx, candidate),
                  ),
                  "ignored",
                );
                const active = yield* Effect.promise(() =>
                  details(activeAdmin, initial.id),
                );
                assert.deepEqual(active.userTasks, [initial.confirmation]);
                assert.equal(active.serviceTasks.length, 1);
                assert.equal(invocations, 1);
              }
              yield* Effect.promise(() =>
                complete(activeReviewer, initial.confirmation),
              );
              const outer = yield* Effect.promise(async () => {
                const state = await details(activeAdmin, initial.id);
                const [task] = state.userTasks;
                assert.equal(state.userTasks.length, 1);
                assert.ok(task);
                assert.equal(task.bpmnElementId, "recordOrder");
                assert.equal(task.scopePath, undefined);
                if (mode === "running") {
                  assert.equal(state.serviceTasks[0]?.state, "withdrawn");
                  assert.equal(
                    state.serviceTasks[0]?.attempts[0]?.terminateEventId,
                    "confirmed",
                  );
                }
                assert.equal(
                  state.data.reminderSent,
                  mode === "sent" ? true : undefined,
                );
                return task;
              });
              if (mode === "running") yield* Deferred.succeed(gate, undefined);
              yield* TestClock.adjust(60_000);
              assert.deepEqual(yield* indexed(store.transactions), []);
              assert.equal(
                yield* store.transactions.run((tx) =>
                  processTimer(tx, candidate),
                ),
                "ignored",
              );
              yield* activeServer.close;
              yield* Effect.promise(store.close);

              store = yield* Effect.promise(() => openStorage(options));
              const third = yield* app(store.transactions, handler);
              yield* Effect.promise(async () => {
                const reader = await signIn(third.origin, "admin");
                const finisher = await signIn(third.origin, "reviewer");
                const state = await details(reader, initial.id);
                assert.deepEqual(state.userTasks, [outer]);
                assert.deepEqual(
                  state.reminderHistory,
                  boundary && mode !== "early"
                    ? [
                        {
                          bpmnElementId: "reminderTimer",
                          activityId: candidate.activityId,
                          versionId: initial.versionId,
                          dueAt: new Date(due).toISOString(),
                          firedAt: new Date(due + 1).toISOString(),
                          scopePath: initial.confirmation.scopePath,
                        },
                      ]
                    : undefined,
                );
                assert.equal(
                  state.serviceTasks.length,
                  mode === "early" ? 0 : 1,
                );
                assert.equal(invocations, mode === "early" ? 0 : 1);
                assert.equal(
                  state.data.reminderSent,
                  mode === "sent" ? true : undefined,
                );
                await complete(finisher, outer);
                assert.equal(
                  (await details(reader, initial.id)).status,
                  "completed",
                );
              });
            }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
          );
        },
      );
    },
  );

  durableStorageSuite(
    boundary
      ? "Boundary reminders under a Scope deadline"
      : "Interrupting Sub-Process deadlines",
    (storage) => {
      test.for([
        "confirmation-wins",
        "restart-both-due",
        "withdraw-running",
        "result-wins",
      ] as const)("commits the single scope exit for %s", async (mode, t) => {
        const options = await storage(t);
        let store = await openStorage(options);
        t.onTestFinished(() => store.close());
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(startTime);
            const deadline = startTime + 60_000;
            const dueAt = new Date(deadline).toISOString();
            const gate = yield* Deferred.make<void>();
            if (mode !== "withdraw-running")
              yield* Deferred.succeed(gate, undefined);
            let invocations = 0;
            const handler = defineEffectServiceHandler(
              { inputs: {}, outputs: { sent: "boolean" } },
              () =>
                Effect.gen(function* () {
                  invocations++;
                  yield* Deferred.await(gate);
                  return { sent: { kind: "boolean", value: true } } as const;
                }),
            );
            let initialStorage = store.transactions;
            if (mode === "confirmation-wins") {
              const source = store.transactions;
              initialStorage = {
                run: (work) =>
                  source.run((tx) => {
                    assert.ok(tx.timers);
                    return work({
                      ...tx,
                      timers: { ...tx.timers, list: () => Effect.succeed([]) },
                    });
                  }),
              };
            }
            const first = yield* app(initialStorage, handler);
            const initial = yield* Effect.promise(async () => {
              const admin = await signIn(first.origin, "admin");
              const actor = await signIn(first.origin, "reviewer");
              const requester = await signIn(first.origin, "requester");
              const model = await json<{ modelId: string; versionId: string }>(
                await admin(
                  "POST",
                  "/deployments",
                  boundary
                    ? withBoundaryReminder(escalationXml)
                    : escalationXml,
                ),
                201,
              );
              const { id } = await json<{ id: string }>(
                await requester("POST", `/models/${model.modelId}/instances`, {
                  versionId: model.versionId,
                  data: {},
                }),
                201,
              );
              const [confirmation] = (await details(admin, id)).userTasks;
              assert.ok(confirmation);
              assert.equal(confirmation.dueAt, dueAt);
              const attemptId = await claim(actor, confirmation);
              return { id, confirmation, attemptId, admin, actor };
            });
            let { admin, actor } = initial;
            const [reminder, scopeTimer] = yield* indexed(store.transactions);
            assert.ok(reminder);
            assert.equal(scopeTimer?.kind, "workflow");
            assert.equal(reminder.dueAt, startTime + 30_000);
            assert.equal(scopeTimer.dueAt, deadline);
            if (boundary)
              assert.equal(reminder.taskId, initial.confirmation.id);
            else {
              assert.equal(reminder.kind, "workflow");
              assert.equal(
                reminder.scopeExecutionId,
                scopeTimer.scopeExecutionId,
              );
            }

            if (mode === "restart-both-due") {
              yield* first.close;
              yield* Effect.promise(store.close);
              yield* TestClock.adjust(60_000);
              store = yield* Effect.promise(() => openStorage(options));
              const restarted = yield* app(store.transactions, handler);
              admin = yield* Effect.promise(() =>
                signIn(restarted.origin, "admin"),
              );
              actor = yield* Effect.promise(() =>
                signIn(restarted.origin, "reviewer"),
              );
            } else if (mode === "confirmation-wins") {
              yield* TestClock.adjust(60_000);
              yield* Effect.promise(() =>
                complete(actor, initial.confirmation, initial.attemptId),
              );
            } else {
              yield* TestClock.adjust(30_000);
              yield* Effect.promise(() =>
                vi.waitFor(async () => {
                  const state = await details(admin, initial.id);
                  assert.equal(state.userTasks[0]?.id, initial.confirmation.id);
                  assert.equal(
                    state.serviceTasks[0]?.state,
                    mode === "result-wins" ? "completed" : "running",
                  );
                  assert.equal(invocations, 1);
                }),
              );
              yield* TestClock.adjust(30_000);
            }

            const view = yield* Effect.promise(() =>
              vi.waitFor(async () => {
                const state = await details(admin, initial.id);
                const [outer] = state.userTasks;
                assert.equal(state.userTasks.length, 1);
                assert.ok(outer);
                assert.equal(
                  outer.bpmnElementId,
                  mode === "confirmation-wins"
                    ? "recordOrder"
                    : "seniorSignOff",
                );
                assert.equal(outer.scopePath, undefined);
                assert.equal(outer.dueAt, undefined);
                assert.equal(
                  state.reminderHistory?.length,
                  boundary &&
                    (mode === "withdraw-running" || mode === "result-wins")
                    ? 1
                    : undefined,
                );
                return { outer, services: state.serviceTasks };
              }),
            );
            assert.deepEqual(yield* indexed(store.transactions), []);
            for (const candidate of [reminder, scopeTimer])
              assert.equal(
                yield* store.transactions.run((tx) =>
                  processTimer(tx, candidate),
                ),
                "ignored",
              );
            if (mode !== "confirmation-wins") {
              yield* Effect.promise(async () => {
                const path = `/tasks/${initial.confirmation.id}`;
                await problem(
                  await actor("POST", `${path}/complete`, {
                    attemptId: initial.attemptId,
                    result: {},
                  }),
                  409,
                  "task-withdrawn",
                );
                const { items } = await json<{
                  items: Record<string, unknown>[];
                }>(await actor("GET", `${path}/history`));
                const last = items.at(-1);
                assert.equal(last?.event, "withdrawn");
                assert.equal(last?.boundaryEventId, "confirmationDeadline");
                assert.equal(last?.dueAt, dueAt);
              });
            }
            if (mode === "withdraw-running") {
              assert.equal(view.services[0]?.state, "withdrawn");
              assert.equal(
                view.services[0]?.attempts[0]?.boundaryEventId,
                "confirmationDeadline",
              );
              yield* Deferred.succeed(gate, undefined);
            } else if (mode === "result-wins") {
              assert.equal(view.services[0]?.state, "completed");
            } else {
              assert.deepEqual(view.services, []);
            }
            yield* TestClock.adjust(1_000);
            yield* Effect.promise(async () => {
              await complete(actor, view.outer);
              const state = await details(admin, initial.id);
              assert.equal(state.status, "completed");
              assert.equal(
                state.data.reminderSent,
                mode === "result-wins" ? true : undefined,
              );
              assert.equal(
                invocations,
                mode === "result-wins" || mode === "withdraw-running" ? 1 : 0,
              );
            });
          }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
        );
      });
    },
  );
}

const combinedExample = readFileSync(
  process.env.GETRIEBE_CONFIRMATION_EXPORT ??
    new URL(
      "../examples/order-approval-with-reviews-and-deadline.bpmn",
      import.meta.url,
    ),
  "utf8",
);

durableStorageSuite("Combined order confirmation", (storage) => {
  test.for([
    "confirm-running",
    "escalate-running",
    "restart-both-due",
  ] as const)(
    "restores the deployed order and handles %s",
    async (scenario, t) => {
      const database = await storage(t);
      let store = await openStorage(database);
      t.onTestFinished(() => store.close());
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(startTime);
          const gate = yield* Deferred.make<void>();
          let calls = 0;
          const handler = defineEffectServiceHandler(
            { inputs: {}, outputs: {} },
            () =>
              Effect.gen(function* () {
                calls++;
                yield* Deferred.await(gate);
                return {};
              }),
          );
          const first = yield* app(
            store.transactions,
            handler,
            "send-confirmation-reminder",
          );
          const id = yield* Effect.promise(async () => {
            const admin = await setupParallelReviewers(first.origin);
            await json(
              await admin("POST", "/roles", {
                key: "senior-reviewer",
                name: "Senior reviewer",
              }),
              201,
            );
            const { modelId, versionId } = await json<{
              modelId: string;
              versionId: string;
            }>(await admin("POST", "/deployments", combinedExample), 201);
            const requester = await signIn(first.origin, "requester");
            const started = await json<{ id: string }>(
              await requester("POST", `/models/${modelId}/instances`, {
                versionId,
                data: { amount: "9500" },
              }),
              201,
            );
            const order = await openParallelOrder(first.origin, started.id);
            for (const kind of ["budget", "einkauf"] as const) {
              const task = await order.member(kind);
              const reviewer = await order.reviewer(kind);
              const attempt = await order.claim(reviewer, task.id);
              await json(
                await order.complete(reviewer, task.id, attempt.id, {
                  reviewVote: true,
                }),
              );
            }
            const [confirmation] = (await details(admin, started.id)).userTasks;
            assert.equal(confirmation?.bpmnElementId, "confirmOrder");
            assert.equal(
              confirmation.dueAt,
              new Date(startTime + 60_000).toISOString(),
            );
            return started.id;
          });
          yield* first.close;
          yield* Effect.promise(store.close);
          yield* TestClock.adjust(
            scenario === "restart-both-due" ? 60_000 : 30_000,
          );

          store = yield* Effect.promise(() => openStorage(database));
          const second = yield* app(
            store.transactions,
            handler,
            "send-confirmation-reminder",
          );
          const reader = yield* Effect.promise(() =>
            signIn(second.origin, "admin"),
          );
          if (scenario !== "restart-both-due") {
            const confirmation = yield* Effect.promise(() =>
              vi.waitFor(async () => {
                const state = await details(reader, id);
                assert.equal(state.serviceTasks[0]?.state, "running");
                const [task] = state.userTasks;
                assert.equal(task?.bpmnElementId, "confirmOrder");
                assert.equal(calls, 1);
                return task;
              }),
            );
            if (scenario === "confirm-running") {
              const reviewer = yield* Effect.promise(() =>
                signIn(second.origin, "reviewer"),
              );
              yield* Effect.promise(() => complete(reviewer, confirmation));
            } else yield* TestClock.adjust(30_000);
          }
          yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const state = await details(reader, id);
              if (scenario === "confirm-running") {
                assert.equal(state.status, "completed");
                assert.deepEqual(state.userTasks, []);
                assert.equal(
                  state.serviceTasks[0]?.attempts[0]?.terminateEventId,
                  "confirmationCompleted",
                );
              } else {
                assert.deepEqual(
                  state.userTasks.map(({ bpmnElementId }) => bpmnElementId),
                  ["seniorSignoff"],
                );
                assert.equal(state.userTasks[0]?.dueAt, undefined);
              }
              if (scenario === "restart-both-due") {
                assert.equal(calls, 0);
                assert.deepEqual(state.serviceTasks, []);
              } else {
                assert.equal(state.serviceTasks.length, 1);
                assert.equal(state.serviceTasks[0]?.state, "withdrawn");
                if (scenario === "escalate-running")
                  assert.equal(
                    state.serviceTasks[0]?.attempts[0]?.boundaryEventId,
                    "confirmationDeadline",
                  );
              }
            }),
          );
          yield* Deferred.succeed(gate, undefined);
          yield* TestClock.adjust(1_000);
          assert.deepEqual(yield* indexed(store.transactions), []);
        }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
      );
    },
  );
});
