import {
  type HttpClient,
  json,
  signIn,
} from "../../../server-test/support/http-client.ts";

export const purchaseRequest = {
  namespace: "urn:example:procurement",
  id: "PurchaseRequestSubmitted.V1",
} as const;

export interface PurchaseReceipt {
  readonly receiptId: string;
  readonly instanceId: string;
  readonly versionId: string;
  readonly status: "started" | "buffered" | "consumed" | "late" | "cancelled";
}

export async function submitPurchaseRequest(
  erp: HttpClient,
  requestId: string,
  amount: string,
) {
  return json<PurchaseReceipt>(
    await erp("POST", "/messages", {
      message: purchaseRequest,
      messageId: requestId,
      payload: { requestId, amount },
    }),
  );
}

if (import.meta.main) {
  const [origin, requestId, amount] = process.argv.slice(2);
  if (!origin || !requestId || !amount)
    throw new Error(
      "Usage: erp.ts <server-origin> <request-id> <decimal-amount>",
    );
  const erp = await signIn(origin, "requester");
  console.log(
    JSON.stringify(
      await submitPurchaseRequest(erp, requestId, amount),
      null,
      2,
    ),
  );
}
