import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { test, vi } from "vitest";
import { importBpmn } from "../../../packages/bpmn/src/index.ts";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import {
  defineMessageAdapter,
  type OutgoingMessage,
  type TransportDecision,
} from "../src/index.ts";
import { createServer } from "./fixture.ts";

const file = (name: string) =>
  readFileSync(
    new URL(`../../../packages/bpmn/fixtures/${name}`, import.meta.url),
    "utf8",
  );

const xml = file("purchase-order-exchange.bpmn");
const schemaFiles = {
  "purchase-order-messages.xsd": file("purchase-order-messages.xsd"),
};
const namespace = "urn:example:procurement";
const issued = { namespace, id: "PurchaseOrderIssued.V1" };
const confirmation = { namespace, id: "PurchaseOrderConfirmed.V1" };
const fields = {
  purchaseOrderId: { kind: "string", required: true },
  supplierId: { kind: "string", required: true },
  amount: { kind: "decimal", required: true },
} as const;

test("the versioned exchange binds the native Message Flows and both retrieval expressions", () => {
  const valid = importBpmn(xml, { schemaFiles });
  assert.equal(valid.status, "valid", JSON.stringify(valid.diagnostics));
  if (valid.status !== "valid") return;
  assert.deepEqual(valid.model.messageExchanges, [
    {
      keyId: "SupplierOrderKey",
      sendTaskId: "SendOrder",
      catchEventId: "WaitForConfirmation",
      outgoingField: "purchaseOrderId",
      incomingField: "purchaseOrderId",
    },
  ]);
  const expression = "<bpmn:messagePath>purchaseOrderId</bpmn:messagePath>";
  const invalid = importBpmn(
    xml.replace(expression, expression.replace("purchaseOrderId", "amount")),
    { schemaFiles },
  );
  assert.equal(invalid.status, "invalid");
  assert.ok(
    invalid.diagnostics.some(
      ({ code }) => code === "invalid-message-conversation",
    ),
  );
});

interface Receipt {
  readonly receiptId: string;
  readonly status: string;
  readonly instanceId: string;
  readonly dispatchId: string;
}
interface Inspection {
  readonly status: string;
  readonly data: Record<string, unknown>;
  readonly issues: readonly { type: string }[];
  readonly messageDispatches?: readonly {
    id: string;
    messageId: string;
    status: string;
  }[];
}

durableStorageSuite("correlated message exchanges", (storage) => {
  test("preserves the buffered reply when task completion cannot resolve the next recipient", async (t) => {
    const database = await storage(t);
    const bootstrap = await createServer({ storage: database });
    t.onTestFinished(bootstrap.close);
    const bootstrapOrigin = await bootstrap.listen({
      host: "127.0.0.1",
      port: 0,
    });
    const reviewerProfile = await json<{ user: { id: string } }>(
      await (await signIn(bootstrapOrigin, "reviewer"))("GET", "/profile"),
    );
    const reviewerId = reviewerProfile.user.id;
    await bootstrap.close();

    const app = await createServer({
      storage: database,
      messageAdapters: [
        defineMessageAdapter(
          {
            message: { type: issued, fields },
            recipientField: "supplierId",
            recipientAccounts: new Map([["Supplier-1", reviewerId]]),
          },
          () => Effect.succeed({ status: "accepted", reference: "submitted" }),
        ),
      ],
      messageSenderGrants: new Map([[reviewerId, [confirmation]]]),
    });
    t.onTestFinished(app.close);
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const admin = await signIn(origin, "admin");
    const reviewer = await signIn(origin, "reviewer");
    const process = xml
      .replace(
        "<bpmn:process ",
        '<bpmn:resource id="reviewer" /><bpmn:process ',
      )
      .replace(
        '<bpmn:startEvent id="OrderReady" />',
        `<bpmn:property id="recipientId" itemSubjectRef="procurement:Text" />
        <bpmn:startEvent id="OrderReady" />`,
      )
      .replace(
        '<bpmn:endEvent id="Confirmed" />',
        `<bpmn:userTask id="ChooseRecipient">
          <bpmn:potentialOwner><bpmn:resourceRef>procurement:reviewer</bpmn:resourceRef></bpmn:potentialOwner>
          <bpmn:ioSpecification>
            <bpmn:dataOutput id="RecipientOutput" name="recipient" itemSubjectRef="procurement:Text" />
            <bpmn:inputSet />
            <bpmn:outputSet><bpmn:dataOutputRefs>RecipientOutput</bpmn:dataOutputRefs></bpmn:outputSet>
          </bpmn:ioSpecification>
          <bpmn:dataOutputAssociation>
            <bpmn:sourceRef>RecipientOutput</bpmn:sourceRef>
            <bpmn:targetRef>recipientId</bpmn:targetRef>
          </bpmn:dataOutputAssociation>
        </bpmn:userTask>
        <bpmn:userTask id="PersonalReview">
          <bpmn:humanPerformer>
            <bpmn:resourceAssignmentExpression>
              <bpmn:formalExpression language="https://tokenjanitor.github.io/getriebe/languages/expression/v1">recipientId</bpmn:formalExpression>
            </bpmn:resourceAssignmentExpression>
          </bpmn:humanPerformer>
        </bpmn:userTask>
        <bpmn:endEvent id="Confirmed" />`,
      )
      .replace(
        'sourceRef="SendOrder" targetRef="WaitForConfirmation"',
        `sourceRef="SendOrder" targetRef="ChooseRecipient" />
        <bpmn:sequenceFlow id="RecipientChosen" sourceRef="ChooseRecipient" targetRef="WaitForConfirmation"`,
      )
      .replace(
        'sourceRef="WaitForConfirmation" targetRef="Confirmed"',
        `sourceRef="WaitForConfirmation" targetRef="PersonalReview" />
        <bpmn:sequenceFlow id="Reviewed" sourceRef="PersonalReview" targetRef="Confirmed"`,
      );
    const { modelId } = await json<{ modelId: string }>(
      await admin("POST", "/deployments", { bpmn: process, schemaFiles }),
      201,
    );
    const purchaseOrderId = "RECIPIENT-REVIEW";
    const { id: instanceId } = await json<{ id: string }>(
      await admin("POST", `/models/${modelId}/instances`, {
        data: { purchaseOrderId, supplierId: "Supplier-1", amount: "12.25" },
      }),
      201,
    );
    const worklist = () =>
      reviewer("GET", `/worklist?instanceId=${instanceId}`).then((response) =>
        json<{ items: readonly { id: string; bpmnElementId: string }[] }>(
          response,
        ),
      );
    const task = await vi.waitFor(async () => {
      const [entry] = (await worklist()).items;
      assert.equal(entry?.bpmnElementId, "ChooseRecipient");
      return entry;
    });
    const taskPath = `/tasks/${task.id}`;
    const { currentAttempt } = await json<{ currentAttempt: { id: string } }>(
      await reviewer("POST", `${taskPath}/claim`),
    );
    const reply = {
      message: confirmation,
      messageId: "confirmation",
      payload: { purchaseOrderId },
    };
    const receipt = await json<Receipt>(
      await reviewer("POST", "/messages", reply),
    );
    assert.equal(receipt.status, "buffered");
    const receiptPath = `/messages/${receipt.receiptId}`;
    const dispatchPath = `/message-dispatches/${receipt.dispatchId}`;
    const details = () =>
      admin("GET", `/instances/${instanceId}`).then((response) =>
        json<Inspection>(response),
      );
    const complete = (recipient: string) =>
      reviewer("POST", `${taskPath}/complete`, {
        attemptId: currentAttempt.id,
        result: { recipient },
      });

    await problem(
      await complete("unknown-account"),
      422,
      "invalid-task-recipient",
    );
    assert.deepEqual(await json(await reviewer("GET", receiptPath)), receipt);
    const dispatch = await json<{ closed: boolean; resolution?: unknown }>(
      await admin("GET", dispatchPath),
    );
    assert.equal(dispatch.closed, false);
    assert.equal(dispatch.resolution, undefined);
    const blocked = await details();
    assert.equal(blocked.data.confirmedOrderId, undefined);
    assert.equal(blocked.data.recipientId, undefined);
    assert.ok(
      blocked.issues.some(({ type }) =>
        type.endsWith("/invalid-task-recipient"),
      ),
    );
    const stillOpen = await json<{
      state: string;
      currentAttempt: { id: string };
    }>(await reviewer("GET", taskPath));
    assert.equal(stillOpen.state, "open");
    assert.equal(stillOpen.currentAttempt.id, currentAttempt.id);

    await json(await complete(reviewerId));
    assert.deepEqual(await json(await reviewer("GET", receiptPath)), {
      ...receipt,
      status: "consumed",
    });
    const resumed = await details();
    assert.equal(resumed.data.confirmedOrderId, purchaseOrderId);
    assert.equal(resumed.data.recipientId, reviewerId);
    assert.deepEqual(resumed.issues, []);
    assert.deepEqual(
      (await worklist()).items.map(({ bpmnElementId }) => bpmnElementId),
      ["PersonalReview"],
    );
  });

  test("persists correlation before submit, consumes replies once and reconciles transport outcomes", async (t) => {
    const database = await storage(t);
    const bootstrap = await createServer({ storage: database });
    t.onTestFinished(bootstrap.close);
    const firstOrigin = await bootstrap.listen({ host: "127.0.0.1", port: 0 });
    async function actor(username: string) {
      return (
        await json<{ user: { id: string } }>(
          await (await signIn(firstOrigin, username))("GET", "/profile"),
        )
      ).user.id;
    }
    const supplier = await actor("reviewer");
    const other = await actor("requester");
    await bootstrap.close();

    const earlyTransport = Promise.withResolvers<TransportDecision>();
    const submissions: { orderId: string; delivery: OutgoingMessage }[] = [];
    const adapter = defineMessageAdapter(
      {
        message: { type: issued, fields },
        recipientField: "supplierId",
        recipientAccounts: new Map([["Supplier-1", supplier]]),
        verifyAcceptance: (delivery, reference) =>
          Effect.succeed(reference === `verified/${delivery.messageId}`),
      },
      (delivery, { purchaseOrderId, amount }) =>
        Effect.gen(function* () {
          const orderId = purchaseOrderId.value;
          assert.equal(amount.value, "12.25");
          submissions.push({ orderId, delivery });
          if (orderId === "EARLY")
            return yield* Effect.promise(() => earlyTransport.promise);
          if (
            orderId === "RETRY" &&
            submissions.filter((entry) => entry.orderId === orderId).length ===
              1
          )
            return {
              status: "failed",
              reason: "Transport rejected the submit",
            } as const;
          if (orderId === "UNKNOWN") return { status: "unknown" } as const;
          return {
            status: "accepted",
            reference: `accepted/${delivery.messageId}`,
          } as const;
        }),
    );
    const options = {
      storage: database,
      messageAdapters: [adapter],
      messageSenderGrants: new Map([
        [supplier, [confirmation]],
        [other, [confirmation]],
      ]),
    } as const;
    const app = await createServer(options);
    t.onTestFinished(app.close);
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const admin = await signIn(origin, "admin");
    const authorized = await signIn(origin, "reviewer");
    const foreign = await signIn(origin, "requester");
    const { modelId } = await json<{ modelId: string }>(
      await admin("POST", "/deployments", { bpmn: xml, schemaFiles }),
      201,
    );
    const catchEvent =
      /<bpmn:intermediateCatchEvent id="WaitForConfirmation"[\s\S]*?<\/bpmn:intermediateCatchEvent>/u.exec(
        xml,
      )?.[0];
    assert.ok(catchEvent);
    const competingStart = xml
      .replace(/<bpmn:collaboration[\s\S]*?<\/bpmn:collaboration>/u, "")
      .replace(/<bpmn:sendTask[\s\S]*?<\/bpmn:sendTask>/u, "")
      .replace('<bpmn:startEvent id="OrderReady" />', "")
      .replace(
        '<bpmn:sequenceFlow id="Send" sourceRef="OrderReady" targetRef="SendOrder" />',
        "",
      )
      .replace(
        '<bpmn:sequenceFlow id="Wait" sourceRef="SendOrder" targetRef="WaitForConfirmation" />',
        "",
      )
      .replace(
        catchEvent,
        catchEvent.replaceAll("intermediateCatchEvent", "startEvent"),
      );
    const purpose = await json<{
      validation: { diagnostics: readonly { code: string }[] };
    }>(
      await admin("POST", "/deployments", {
        bpmn: competingStart,
        schemaFiles,
      }),
      422,
    );
    assert.ok(
      purpose.validation.diagnostics.some(
        ({ code }) => code === "message-purpose-conflict",
      ),
    );
    async function start(purchaseOrderId: string) {
      return (
        await json<{ id: string }>(
          await admin("POST", `/models/${modelId}/instances`, {
            data: {
              purchaseOrderId,
              supplierId: "Supplier-1",
              amount: "12.25",
            },
          }),
          201,
        )
      ).id;
    }
    const body = (purchaseOrderId: string, messageId = purchaseOrderId) => ({
      message: confirmation,
      messageId,
      payload: { purchaseOrderId },
    });
    const reply = async (id: string) =>
      json<Receipt>(await authorized("POST", "/messages", body(id)));
    const details = async (id: string) =>
      json<Inspection>(await admin("GET", `/instances/${id}`));
    async function waitStatus(id: string, status: string) {
      return vi.waitFor(
        async () => {
          const dispatch = (await details(id)).messageDispatches?.[0];
          assert.ok(dispatch);
          assert.equal(dispatch.status, status);
          return dispatch;
        },
        { timeout: 5000, interval: 25 },
      );
    }

    const early = await start("EARLY");
    await vi.waitFor(() => assert.equal(submissions.length, 1));
    await problem(
      await foreign("POST", "/messages", body("EARLY")),
      403,
      "message-forbidden",
    );
    await problem(
      await authorized("POST", "/messages", body("unknown")),
      404,
      "unknown-message-correlation",
    );
    const buffered = await reply("EARLY");
    assert.equal(buffered.status, "buffered");
    assert.equal(buffered.instanceId, early);
    assert.equal((await details(early)).data.confirmedOrderId, undefined);
    await problem(
      await authorized("POST", "/messages", body("EARLY", "another")),
      409,
      "confirmation-already-received",
    );
    assert.deepEqual(await reply("EARLY"), buffered);
    const duplicateOrder = await start("EARLY");
    assert.ok(
      (await details(duplicateOrder)).issues.some(({ type }) =>
        type.endsWith("/duplicate-message-correlation"),
      ),
    );
    assert.equal(submissions.length, 1);
    earlyTransport.resolve({ status: "accepted", reference: "early-accepted" });
    await vi.waitFor(async () => {
      assert.equal((await details(early)).data.confirmedOrderId, "EARLY");
    });
    assert.deepEqual(await reply("EARLY"), { ...buffered, status: "consumed" });

    const one = await start("ONE");
    const two = await start("TWO");
    await waitStatus(one, "accepted");
    await waitStatus(two, "accepted");
    assert.equal((await reply("TWO")).instanceId, two);
    assert.equal((await details(one)).data.confirmedOrderId, undefined);
    assert.equal((await reply("ONE")).instanceId, one);
    assert.equal((await details(two)).data.confirmedOrderId, "TWO");

    const failed = await start("RETRY");
    const retry = await waitStatus(failed, "failed");
    await json(await admin("POST", `/message-dispatches/${retry.id}/attempts`));
    assert.equal(
      (await waitStatus(failed, "accepted")).messageId,
      retry.messageId,
    );
    assert.deepEqual(
      submissions
        .filter(({ orderId }) => orderId === "RETRY")
        .map(({ delivery }) => delivery.messageId),
      [retry.messageId, retry.messageId],
    );
    assert.equal((await reply("RETRY")).status, "consumed");

    const uncertain = await start("UNKNOWN");
    const unknown = await waitStatus(uncertain, "unknown");
    const path = `/message-dispatches/${unknown.id}`;
    await problem(
      await admin("POST", `${path}/attempts`),
      409,
      "message-dispatch-state-conflict",
    );
    await problem(
      await admin("POST", `${path}/acceptance`, { reference: "made-up" }),
      422,
      "unverified-message-acceptance",
    );
    const unknownReply = await reply("UNKNOWN");
    assert.equal(unknownReply.status, "buffered");
    await app.close();
    const restarted = await createServer(options);
    t.onTestFinished(restarted.close);
    const againOrigin = await restarted.listen({ host: "127.0.0.1", port: 0 });
    const again = await signIn(againOrigin, "admin");
    const supplierAgain = await signIn(againOrigin, "reviewer");
    await json(
      await again("POST", `${path}/acceptance`, {
        reference: `verified/${unknown.messageId}`,
      }),
    );
    assert.equal(
      submissions.filter(({ orderId }) => orderId === "UNKNOWN").length,
      1,
    );
    assert.deepEqual(
      await json(
        await supplierAgain("GET", `/messages/${unknownReply.receiptId}`),
      ),
      { ...unknownReply, status: "consumed" },
    );
  }, 25000);
});
