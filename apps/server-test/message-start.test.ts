import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Workflow } from "@getriebe/workflow";
import { test } from "vitest";
import { importBpmn } from "../../packages/bpmn/src/index.ts";
import { launchCli } from "./support/cli-fixture.ts";
import { json, problem, request, signIn } from "./support/http-client.ts";
import { durableStorageSuite } from "./support/storage-fixture.ts";

const fixture = (name: string) =>
  readFileSync(
    new URL(`../../packages/bpmn/fixtures/${name}`, import.meta.url),
    "utf8",
  );
const bpmn = fixture("purchase-request-start.bpmn");
const xsd = fixture("purchase-request.xsd");
const bundle = (xml = bpmn, schema = xsd) => ({
  bpmn: xml,
  schemaFiles: { "purchase-request.xsd": schema },
});

const v1 = {
  namespace: "urn:example:procurement",
  id: "PurchaseRequestSubmitted.V1",
};
const v2 = { ...v1, id: "PurchaseRequestSubmitted.V2" };
const startV1 =
  / {4}<bpmn:startEvent id="RequestSubmittedV1">[\s\S]*?<\/bpmn:startEvent>/u.exec(
    bpmn,
  )?.[0];
const declarationV1 =
  / {2}<bpmn:message id="PurchaseRequestSubmitted\.V1"[\s\S]*?\/>/u.exec(
    bpmn,
  )?.[0];
const itemV1 =
  / {2}<bpmn:itemDefinition id="PurchaseRequestPayload"[^\n]*\/>/u.exec(
    bpmn,
  )?.[0];
assert.ok(startV1 && declarationV1 && itemV1);

const startV2 = startV1
  .replaceAll("V1", "V2")
  .replaceAll("PurchaseRequestPayload", "PurchaseRequestPayloadV2")
  .replace("/requestId", "/purchaseRequestId");
const withBoth = bpmn
  .replace(
    itemV1,
    `${itemV1}\n${itemV1.replaceAll("PurchaseRequestPayload", "PurchaseRequestPayloadV2").replace('payloads:PurchaseRequest"', 'payloads:PurchaseRequestV2"')}`,
  )
  .replace(
    declarationV1,
    `${declarationV1}\n${declarationV1.replaceAll("V1", "V2").replace("PurchaseRequestPayload", "PurchaseRequestPayloadV2")}`,
  )
  .replace(
    startV1,
    `${startV1}\n${startV2}\n    <bpmn:exclusiveGateway id="StartSelected" />`,
  )
  .replace(
    'sourceRef="RequestSubmittedV1" targetRef="ApproveRequest"',
    'sourceRef="RequestSubmittedV1" targetRef="StartSelected"',
  )
  .replace(
    '    <bpmn:sequenceFlow id="FinishApproval"',
    `
    <bpmn:sequenceFlow id="ReviewV2" sourceRef="RequestSubmittedV2" targetRef="StartSelected" />
    <bpmn:sequenceFlow id="ReviewSelected" sourceRef="StartSelected" targetRef="ApproveRequest" />
    <bpmn:sequenceFlow id="FinishApproval"`,
  );
const xsdBoth = xsd.replace(
  "</xs:schema>",
  `
  <xs:complexType name="PurchaseRequestV2">
    <xs:sequence>
      <xs:element name="purchaseRequestId" type="xs:string" />
      <xs:element name="amount" type="xs:decimal" />
      <xs:element name="expedited" type="xs:boolean" minOccurs="0" />
    </xs:sequence>
  </xs:complexType>
</xs:schema>`,
);
const onlyV2 = withBoth
  .replace(startV1, "")
  .replace(declarationV1, "")
  .replace(itemV1, "")
  .replace(/ {4}<bpmn:sequenceFlow id="ReviewV1"[^\n]*\/>\n/u, "");

const originalPayload = {
  requestId: "ERP-1",
  amount: "10000.00000000000000001",
};
const firstDelivery = {
  message: v1,
  messageId: "erp-1",
  payload: originalPayload,
};
const nextPayload = {
  purchaseRequestId: "ERP-2",
  amount: "24",
  expedited: true,
};

test("the workflow library can select each imported Message Start and bind its typed payload", () => {
  const files = bundle(withBoth, xsdBoth);
  const parsed = importBpmn(files.bpmn, { schemaFiles: files.schemaFiles });
  assert.equal(parsed.status, "valid", JSON.stringify(parsed.diagnostics));
  if (parsed.status !== "valid") return;

  const workflow = new Workflow({
    ...parsed.model,
    id: parsed.model.processId,
    nodes: parsed.model.nodes.map((node) => {
      assert.ok(["messageStart", "userTask", "end", "xor"].includes(node.kind));
      if (node.kind === "messageStart" || node.kind === "xor") return node;
      if (node.kind === "userTask")
        return {
          id: node.id,
          kind: node.kind,
          requiredInputs: node.inputs.map(({ source }) => source),
        };
      return { id: node.id, kind: "end" };
    }),
  });
  assert.throws(() => workflow.start(), /None Start Event/);
  for (const [message, payload, startId, requestId] of [
    [v1, originalPayload, "RequestSubmittedV1", "ERP-1"],
    [v2, nextPayload, "RequestSubmittedV2", "ERP-2"],
  ] as const) {
    const { instance, data } = workflow.startMessage(message, payload);
    assert.deepEqual(data.requestId, { kind: "string", value: requestId });
    assert.deepEqual(data.amount, { kind: "decimal", value: payload.amount });
    assert.deepEqual(
      data.expedited,
      "expedited" in payload ? { kind: "boolean", value: true } : undefined,
    );
    let execution = workflow.restore(instance.snapshot());
    const activated: string[] = [];
    for (let index = 0; index < 3; index++) {
      const advanced = workflow.advance(execution, data);
      const nodeId =
        advanced.executedNodeId ?? advanced.activatedActivity?.nodeId;
      assert.ok(nodeId);
      activated.push(nodeId);
      execution = advanced.instance;
    }
    assert.deepEqual(activated, [startId, "StartSelected", "ApproveRequest"]);
  }
  assert.throws(
    () => workflow.startMessage(v2, originalPayload),
    /Unknown process field/,
  );
  assert.throws(
    () =>
      workflow.startMessage(
        { ...v1, namespace: "urn:elsewhere" },
        originalPayload,
      ),
    /no matching Message Start/,
  );
  assert.throws(
    () => workflow.startMessage(v1, { amount: "24" }),
    /Missing message field/,
  );
});

test("the importer diagnoses unresolved files, unsupported XSD fields and conflicting bindings", () => {
  for (const [files, code] of [
    [{ bpmn, schemaFiles: {} }, "missing-message-schema"],
    [
      bundle(
        bpmn.replace(
          'location="purchase-request.xsd"',
          'location="https://example.com/purchase-request.xsd"',
        ),
      ),
      "invalid-message-import",
    ],
    [
      bundle(bpmn, xsd.replace('type="xs:decimal"', 'type="xs:double"')),
      "unsupported-message-schema",
    ],
    [
      bundle(
        bpmn.replace("$RequestPayloadV1/amount", "$RequestPayloadV1/requestId"),
      ),
      "invalid-message-binding",
    ],
    [
      bundle(
        withBoth
          .replace(
            'messageRef="procurement:PurchaseRequestSubmitted.V2"',
            'messageRef="procurement:PurchaseRequestSubmitted.V1"',
          )
          .replace(
            'id="RequestPayloadV2" itemSubjectRef="procurement:PurchaseRequestPayloadV2"',
            'id="RequestPayloadV2" itemSubjectRef="procurement:PurchaseRequestPayload"',
          )
          .replace("/purchaseRequestId", "/requestId"),
        xsdBoth,
      ),
      "duplicate-message-start",
    ],
  ] as const) {
    const result = importBpmn(files.bpmn, { schemaFiles: files.schemaFiles });
    assert.equal(result.status, "invalid");
    assert.ok(
      result.diagnostics.some((entry) => entry.code === code),
      JSON.stringify(result.diagnostics),
    );
  }
});

interface Receipt {
  readonly receiptId: string;
  readonly status: string;
  readonly instanceId: string;
  readonly modelId: string;
  readonly versionId: string;
}

durableStorageSuite("durable Message Starts", (storage) => {
  test("validates and deploys BPMN with XSD, selects the current version and replays authorized receipts", async (t) => {
    const database = await storage(t);
    const bootstrap = launchCli(t, database, { examples: false });
    const requester0 = await signIn(await bootstrap.origin(), "requester");
    const {
      user: { id: accountId },
    } = await json<{ user: { id: string } }>(
      await requester0("GET", "/profile"),
    );
    await bootstrap.stop();

    const grants = { accountId, messages: [v1, v2] };
    const configured = { examples: false, messageSenderGrants: [grants] };
    const server = launchCli(t, database, configured);
    const origin = await server.origin();
    const admin = await signIn(origin, "admin");
    const erp = await signIn(origin, "requester");
    const reviewer = await signIn(origin, "reviewer");
    const deploy = async (files: ReturnType<typeof bundle>) =>
      json<{ modelId: string; versionId: string }>(
        await admin("POST", "/deployments", files),
        201,
      );
    const receive = (body: object) =>
      erp("POST", "/messages", body).then((response) =>
        json<Receipt>(response),
      );

    const validation = await json<{ deployable: boolean }>(
      await admin("POST", "/model-validations", bundle()),
    );
    assert.equal(validation.deployable, true);
    const first = await deploy(bundle());
    assert.deepEqual(
      await json(
        await admin("GET", `/model-versions/${first.versionId}/schema-files`),
      ),
      bundle().schemaFiles,
    );
    await problem(
      await request(origin, "/messages/00000000-0000-0000-0000-000000000000"),
      401,
      "authentication-required",
    );
    await problem(
      await reviewer("POST", "/messages", firstDelivery),
      403,
      "message-forbidden",
    );
    await problem(
      await erp("POST", "/messages", {
        ...firstDelivery,
        payload: { requestId: "ERP-1" },
      }),
      422,
      "invalid-message-payload",
    );
    await problem(
      await erp("POST", "/messages", {
        ...firstDelivery,
        payload: { ...originalPayload, amount: true },
      }),
      422,
      "invalid-message-payload",
    );

    const race = await Promise.all(
      Array.from({ length: 4 }, () => receive(firstDelivery)),
    );
    const receipt = race[0];
    assert.ok(receipt);
    assert.ok(race.every(({ receiptId }) => receiptId === receipt.receiptId));
    assert.equal(receipt.status, "started");
    assert.equal(receipt.versionId, first.versionId);
    const instance = await json<{
      data: object;
      userTasks: readonly { bpmnElementId: string }[];
    }>(await erp("GET", `/instances/${receipt.instanceId}`));
    assert.deepEqual(instance.data, originalPayload);
    assert.deepEqual(
      instance.userTasks.map(({ bpmnElementId }) => bpmnElementId),
      ["ApproveRequest"],
    );
    const list = await json<{ items: readonly { id: string }[] }>(
      await erp("GET", "/instances"),
    );
    assert.deepEqual(
      list.items.map(({ id }) => id),
      [receipt.instanceId],
    );

    const receiptPath = `/messages/${receipt.receiptId}`;
    await problem(
      await admin("GET", receiptPath),
      404,
      "message-receipt-not-found",
    );
    await problem(
      await erp("POST", "/messages", {
        ...firstDelivery,
        payload: { ...originalPayload, amount: "999" },
      }),
      409,
      "message-delivery-conflict",
    );
    await problem(
      await erp("POST", "/messages", {
        message: v2,
        messageId: firstDelivery.messageId,
        payload: nextPayload,
      }),
      409,
      "message-delivery-conflict",
    );

    for (const [files, code] of [
      [
        bundle(
          bpmn,
          xsd.replace('name="amount"', 'name="amount" minOccurs="0"'),
        ),
        "message-contract-changed",
      ],
      [
        bundle(bpmn.replace('id="PurchaseApproval"', 'id="DifferentProcess"')),
        "message-start-conflict",
      ],
    ] as const) {
      const rejected = await json<{
        validation: { diagnostics: readonly { code: string }[] };
      }>(await admin("POST", "/deployments", files), 422);
      assert.ok(
        rejected.validation.diagnostics.some((entry) => entry.code === code),
        JSON.stringify(rejected),
      );
    }

    const second = await deploy(bundle(withBoth, xsdBoth));
    assert.equal(second.modelId, first.modelId);
    assert.equal(
      (await receive({ ...firstDelivery, messageId: "erp-second-v1" }))
        .versionId,
      second.versionId,
    );
    assert.equal(
      (
        await receive({
          message: v2,
          messageId: "erp-second-v2",
          payload: nextPayload,
        })
      ).versionId,
      second.versionId,
    );

    const third = await deploy(bundle(onlyV2, xsdBoth));
    await problem(
      await erp("POST", "/messages", {
        ...firstDelivery,
        messageId: "erp-after-removal",
      }),
      404,
      "message-start-not-found",
    );
    assert.deepEqual(
      await receive({
        ...firstDelivery,
        payload: {
          amount: originalPayload.amount,
          requestId: originalPayload.requestId,
        },
      }),
      receipt,
    );
    assert.equal(
      (
        await receive({
          message: v2,
          messageId: "erp-third-v2",
          payload: nextPayload,
        })
      ).versionId,
      third.versionId,
    );
    assert.equal(
      (await admin("POST", `/model-versions/${third.versionId}/archive`))
        .status,
      204,
    );
    assert.equal(
      (await receive({ ...firstDelivery, messageId: "erp-after-archive" }))
        .versionId,
      second.versionId,
    );
    assert.equal(
      (await admin("POST", `/model-versions/${third.versionId}/reactivate`))
        .status,
      204,
    );
    await problem(
      await erp("POST", "/messages", {
        ...firstDelivery,
        messageId: "erp-after-reactivation",
      }),
      404,
      "message-start-not-found",
    );

    await server.stop();
    const restarted = launchCli(t, database, configured);
    const erpAgain = await signIn(await restarted.origin(), "requester");
    assert.deepEqual(await json(await erpAgain("GET", receiptPath)), receipt);
    assert.deepEqual(
      await json(await erpAgain("POST", "/messages", firstDelivery)),
      receipt,
    );
    await restarted.stop();

    const revoked = launchCli(t, database, {
      examples: false,
      messageSenderGrants: [{ accountId, messages: [v2] }],
    });
    const erpRevoked = await signIn(await revoked.origin(), "requester");
    await problem(
      await erpRevoked("GET", receiptPath),
      403,
      "message-forbidden",
    );
    await problem(
      await erpRevoked("POST", "/messages", firstDelivery),
      403,
      "message-forbidden",
    );
  }, 20000);
});
