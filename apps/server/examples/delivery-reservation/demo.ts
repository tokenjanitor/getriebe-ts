import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { makeServer } from "@getriebe/server";
import { Effect, Redacted } from "effect";
import {
  type HttpClient,
  json,
  signIn,
} from "../../../server-test/support/http-client.ts";
import { startInventory } from "../http-connector/inventory.ts";

interface Instance {
  readonly id: string;
  readonly status: string;
  readonly data: { readonly confirmedReservation?: string };
  readonly userTasks: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
  }[];
  readonly serviceTasks: readonly {
    readonly id: string;
    readonly state: string;
    readonly attempts: readonly {
      readonly id: string;
      readonly faultCode?: string;
    }[];
  }[];
  readonly modeledErrors?: readonly {
    readonly errorCode: string;
    readonly source: {
      readonly serviceExecutionId?: string;
      readonly serviceAttemptId?: string;
    };
    readonly handler?: { readonly bpmnElementId: string };
  }[];
}

async function poll(
  admin: HttpClient,
  id: string,
  settled: (instance: Instance) => boolean,
) {
  const deadline = Date.now() + 5_000;
  do {
    const instance = await json<Instance>(
      await admin("GET", `/instances/${id}`),
    );
    if (settled(instance)) return instance;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error("The reservation workflow did not reach its expected state");
}

const run = Effect.gen(function* () {
  const secret = "local-inventory-demo";
  const inventory = yield* Effect.acquireRelease(
    Effect.promise(() => startInventory("test", secret, 0)),
    (running) => Effect.promise(running.close),
  );
  const server = yield* makeServer({
    storage: { kind: "sqlite", path: ":memory:" },
    httpConnections: [
      {
        name: "inventory",
        baseUrl: inventory.baseUrl,
        auth: { header: "X-Inventory-Key", value: Redacted.make(secret) },
      },
    ],
  });
  const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
  yield* Effect.promise(async () => {
    const admin = await signIn(origin, "admin");
    const reviewer = await signIn(origin, "reviewer");
    const read = (file: string) =>
      readFile(new URL(file, import.meta.url), "utf8");
    const [bpmn, xsd] = await Promise.all([
      read("order-delivery-reservation.bpmn"),
      read("reservation.xsd"),
    ]);
    const { modelId, versionId } = await json<{
      modelId: string;
      versionId: string;
    }>(
      await admin("POST", "/deployments", {
        bpmn,
        schemaFiles: { "reservation.xsd": xsd },
      }),
      201,
    );
    const start = async (requestedSlot: string) => {
      const { id } = await json<{ id: string }>(
        await admin("POST", `/models/${modelId}/instances`, {
          versionId,
          data: { requestedSlot, warehouse: "north" },
        }),
        201,
      );
      return id;
    };
    const ordinaryId = await start("morning");
    const ordinary = await poll(
      admin,
      ordinaryId,
      ({ status }) => status === "completed",
    );
    assert.equal(ordinary.data.confirmedReservation, "test-north-morning");
    assert.equal(ordinary.modeledErrors, undefined);
    console.log(`Available slot · ${ordinary.data.confirmedReservation}`);

    const retryId = await start("closed");
    const waiting = await poll(
      admin,
      retryId,
      ({ userTasks }) => userTasks.length === 1,
    );
    assert.equal(waiting.data.confirmedReservation, undefined);
    const [execution] = waiting.serviceTasks;
    const [error] = waiting.modeledErrors ?? [];
    const [choose] = waiting.userTasks;
    assert.ok(execution && error && choose);
    const [firstAttempt] = execution.attempts;
    assert.ok(firstAttempt);
    assert.equal(execution.state, "faulted");
    assert.equal(firstAttempt.faultCode, "DELIVERY_WINDOW_CLOSED");
    assert.equal(error.source.serviceExecutionId, execution.id);
    assert.equal(error.source.serviceAttemptId, firstAttempt.id);
    assert.equal(error.handler?.bpmnElementId, "CatchWindowClosed");
    assert.equal(choose.bpmnElementId, "ChooseAnotherSlot");
    console.log(
      `Closed slot · ${error.errorCode} · Choose another delivery slot`,
    );

    const { currentAttempt } = await json<{ currentAttempt: { id: string } }>(
      await reviewer("POST", `/tasks/${choose.id}/claim`),
    );
    await json(
      await reviewer("POST", `/tasks/${choose.id}/complete`, {
        attemptId: currentAttempt.id,
        result: { slotId: "afternoon" },
      }),
    );
    const recovered = await poll(
      admin,
      retryId,
      ({ status }) => status === "completed",
    );
    assert.equal(recovered.data.confirmedReservation, "test-north-afternoon");
    const succeeded = recovered.serviceTasks.find(
      ({ state }) => state === "completed",
    );
    assert.ok(succeeded && succeeded.id !== execution.id);
    assert.equal(succeeded.attempts.length, 1);
    assert.deepEqual(recovered.modeledErrors, waiting.modeledErrors);
    console.log(
      `Reselected slot · ${recovered.data.confirmedReservation} · new service execution`,
    );
  });
});

await Effect.runPromise(Effect.scoped(run));
