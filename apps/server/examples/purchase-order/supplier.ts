import { defineMessageAdapter, type OutgoingMessage } from "@getriebe/server";
import { Effect } from "effect";
import {
  type HttpClient,
  json,
  signIn,
} from "../../../server-test/support/http-client.ts";
import type { PurchaseReceipt } from "./erp.ts";

export const supplierLogin = {
  username: "supplier",
  password: "supplier-demo",
};
export const supplierId = "SUPPLIER-1";
export const orderConfirmed = {
  namespace: "urn:example:procurement",
  id: "PurchaseOrderConfirmed.V1",
} as const;

type ReceivedOrder = OutgoingMessage & {
  readonly purchaseOrderId: string;
  readonly supplierId: string;
  readonly amount: string;
};

export function simulateSupplier(
  accountId: string,
  onOrder: (order: ReceivedOrder) => void,
) {
  return defineMessageAdapter(
    {
      message: {
        type: {
          namespace: "urn:example:procurement",
          id: "PurchaseOrderIssued.V1",
        },
        fields: {
          purchaseOrderId: { kind: "string", required: true },
          supplierId: { kind: "string", required: true },
          amount: { kind: "decimal", required: true },
        },
      },
      recipientField: "supplierId",
      recipientAccounts: new Map([[supplierId, accountId]]),
    },
    (delivery, payload) =>
      Effect.sync(() => {
        onOrder({
          ...delivery,
          purchaseOrderId: payload.purchaseOrderId.value,
          supplierId: payload.supplierId.value,
          amount: payload.amount.value,
        });
        return {
          status: "accepted",
          reference: `supplier/${delivery.messageId}`,
        } as const;
      }),
  );
}

export async function confirmPurchaseOrder(
  supplier: HttpClient,
  purchaseOrderId: string,
) {
  return json<PurchaseReceipt>(
    await supplier("POST", "/messages", {
      message: orderConfirmed,
      messageId: `confirmation-${purchaseOrderId}`,
      payload: { purchaseOrderId },
    }),
  );
}

if (import.meta.main) {
  const [origin, purchaseOrderId] = process.argv.slice(2);
  if (!origin || !purchaseOrderId)
    throw new Error("Usage: supplier.ts <server-origin> <purchase-order-id>");
  const supplier = await signIn(
    origin,
    supplierLogin.username,
    supplierLogin.password,
  );
  console.log(
    JSON.stringify(
      await confirmPurchaseOrder(supplier, purchaseOrderId),
      null,
      2,
    ),
  );
}
