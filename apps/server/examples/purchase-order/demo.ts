import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { makeServer } from "@getriebe/server";
import { Effect, Exit, Scope } from "effect";
import {
  type HttpClient,
  json,
  signIn,
} from "../../../server-test/support/http-client.ts";
import { openSqlite } from "../../src/persistence/sqlite.ts";
import { purchaseRequest, submitPurchaseRequest } from "./erp.ts";
import {
  confirmPurchaseOrder,
  orderConfirmed,
  simulateSupplier,
  supplierId,
  supplierLogin,
} from "./supplier.ts";

interface WorkItem {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly state: string;
}
interface InstancedOrder {
  readonly status: string;
  readonly data: { readonly confirmedOrderId?: string };
  readonly messageDispatches?: readonly {
    readonly status: string;
    readonly messageId: string;
    readonly resolution?: { readonly kind: string };
    readonly reply?: { readonly status: string; readonly receivedAt: string };
  }[];
}
type AccountId = { readonly id: string };

async function poll<A>(
  check: () => Promise<A | undefined>,
  limitMs: number,
  message: string,
): Promise<A> {
  const deadline = Date.now() + limitMs;
  do {
    const result = await check();
    if (result !== undefined) return result;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function workItem(
  worklist: HttpClient,
  instanceId: string,
  elementId: string,
) {
  const { items } = await json<{ items: readonly WorkItem[] }>(
    await worklist(
      "GET",
      `/worklist?instanceId=${encodeURIComponent(instanceId)}`,
    ),
  );
  return items.find(({ bpmnElementId }) => bpmnElementId === elementId);
}

async function approve(
  worklist: HttpClient,
  instanceId: string,
  purchaseOrderId: string,
) {
  const approval = await poll(
    () => workItem(worklist, instanceId, "ApproveRequest"),
    5000,
    "The approval did not appear in the Worklist",
  );
  const { currentAttempt } = await json<{
    currentAttempt: { id: string; inputs: { amount: string } };
  }>(await worklist("POST", `/tasks/${approval.id}/claim`));
  assert.equal(currentAttempt.inputs.amount, "1250.5");
  await json(
    await worklist("POST", `/tasks/${approval.id}/complete`, {
      attemptId: currentAttempt.id,
      result: { purchaseOrderId, supplierId },
    }),
  );
}

async function loadModel() {
  const read = (file: string) =>
    readFile(new URL(file, import.meta.url), "utf8");
  const [bpmn, request, order] = await Promise.all([
    read("purchase-order.bpmn"),
    read("purchase-request.xsd"),
    read("purchase-order-messages.xsd"),
  ]);
  return {
    bpmn,
    schemaFiles: {
      "purchase-request.xsd": request,
      "purchase-order-messages.xsd": order,
    },
  };
}

const run = Effect.gen(function* () {
  const serve = process.argv.includes("--serve");
  const transactions = yield* openSqlite({ path: ":memory:" });
  const bootstrapScope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const bootstrap = yield* Scope.provide(
    makeServer({ transactions }),
    bootstrapScope,
  );
  const initialOrigin = yield* bootstrap.listen({ host: "127.0.0.1", port: 0 });
  const accounts = yield* Effect.promise(async () => {
    const admin = await signIn(initialOrigin, "admin");
    const erp = await signIn(initialOrigin, "requester");
    const { user } = await json<{ user: AccountId }>(
      await erp("GET", "/profile"),
    );
    const supplier = await json<AccountId>(
      await admin("POST", "/users", {
        ...supplierLogin,
        displayName: "Supplier integration",
      }),
      201,
    );
    return { erp: user.id, supplier: supplier.id };
  });
  yield* Scope.close(bootstrapScope, Exit.void);
  const orders = new Map<string, string>();
  const adapter = simulateSupplier(accounts.supplier, (order) => {
    const previous = orders.get(order.purchaseOrderId);
    assert.ok(previous === undefined || previous === order.messageId);
    orders.set(order.purchaseOrderId, order.messageId);
    if (serve)
      console.log(
        `Supplier accepted ${order.purchaseOrderId}, ${order.amount}, message ${order.messageId}`,
      );
  });
  const server = yield* makeServer({
    transactions,
    messageAdapters: [adapter],
    messageSenderGrants: new Map([
      [accounts.erp, [purchaseRequest]],
      [accounts.supplier, [orderConfirmed]],
    ]),
  });
  const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
  yield* Effect.promise(async () => {
    const admin = await signIn(origin, "admin");
    const { versionId } = await json<{ versionId: string }>(
      await admin("POST", "/deployments", await loadModel()),
      201,
    );
    if (serve) {
      console.log(`Purchase order demo listening at ${origin}`);
      console.log(
        `Connect Worklist with GETRIEBE_API_ORIGIN=${origin}. Sign in as reviewer / reviewer.`,
      );
      console.log(
        `Complete the approval with supplierId ${supplierId} and a unique purchaseOrderId.`,
      );
      return;
    }
    const [erp, worklist, supplier] = await Promise.all([
      signIn(origin, "requester"),
      signIn(origin, "reviewer"),
      signIn(origin, supplierLogin.username, supplierLogin.password),
    ]);
    const details = async (id: string) =>
      json<InstancedOrder>(await admin("GET", `/instances/${id}`));
    for (const outcome of ["confirmed", "timeout"] as const) {
      const purchaseOrderId = `PO-${outcome === "confirmed" ? "4711" : "4712"}`;
      const requestId = `ERP-${purchaseOrderId}`;
      const start = await submitPurchaseRequest(erp, requestId, "1250.50");
      assert.equal(start.versionId, versionId);
      await approve(worklist, start.instanceId, purchaseOrderId);
      const sent = await poll(
        async () => {
          const dispatch = (await details(start.instanceId))
            .messageDispatches?.[0];
          return dispatch?.status === "accepted" ? dispatch : undefined;
        },
        5000,
        "The supplier did not accept the dispatch",
      );
      assert.equal(sent.messageId, orders.get(purchaseOrderId));

      const followUp = () => workItem(worklist, start.instanceId, "FollowUp");
      if (outcome === "timeout")
        await poll(
          followUp,
          15_000,
          "The follow-up did not appear in the Worklist",
        );
      const answer = await confirmPurchaseOrder(supplier, purchaseOrderId);
      const receipt = await json<typeof answer>(
        await supplier("GET", `/messages/${answer.receiptId}`),
      );
      assert.equal(receipt.receiptId, answer.receiptId);
      assert.equal(receipt.instanceId, start.instanceId);
      assert.equal(
        receipt.status,
        outcome === "confirmed" ? "consumed" : "late",
      );
      const instance = await details(start.instanceId);
      const exchange = instance.messageDispatches?.[0];
      assert.equal(
        exchange?.resolution?.kind,
        outcome === "confirmed" ? "message" : "timeout",
      );
      assert.equal(exchange?.reply?.status, receipt.status);
      if (outcome === "confirmed") {
        assert.equal(instance.status, "completed");
        assert.equal(instance.data.confirmedOrderId, purchaseOrderId);
        assert.equal(await followUp(), undefined);
      } else {
        assert.ok(await followUp());
        assert.equal(instance.data.confirmedOrderId, undefined);
      }
      assert.deepEqual(
        await submitPurchaseRequest(erp, requestId, "1250.50"),
        start,
      );
      console.log(
        JSON.stringify({
          purchaseOrderId,
          instanceId: start.instanceId,
          sentMessageId: sent.messageId,
          receiptId: receipt.receiptId,
          reply: receipt.status,
          winner: exchange?.resolution?.kind,
          followUp: (await followUp())?.bpmnElementId ?? null,
        }),
      );
    }
  });
  if (serve) yield* Effect.never;
});

await Effect.runPromise(Effect.scoped(run));
