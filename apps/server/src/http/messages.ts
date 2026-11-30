import type { BpmnCapability } from "@getriebe/bpmn";
import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  OpenApi,
} from "effect/http-api";
import {
  getMessageReceipt,
  type MessagePermissions,
  receiveMessage,
} from "../messages/inbox.ts";
import { MessageDelivery, MessageReceipt } from "../messages/receipts.ts";
import type { TransactionService } from "../persistence/transactions.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  problem,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import { startProblem } from "./instances.ts";
import { HttpProblem, httpFailure } from "./problems.ts";
import type { RequestContext } from "./transport.ts";

const path = "/api/v1/messages";
const errors = [
  problem(401),
  problem(403),
  problem(404),
  problem(409),
  problem(503),
] as const;

export const messageGroup = HttpApiGroup.make("messages")
  .add(
    HttpApiEndpoint.post("receive", path, {
      payload: MessageDelivery,
      success: jsonSuccess(MessageReceipt),
      error: [...errors, problem(422)],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Deliver a BPMN message",
        description:
          "Requires a grant for the exact message type. After an uncertain response, send the same type, messageId, and payload as the same account. The server returns the existing receipt. Reusing a messageId with different content returns 409 message-delivery-conflict.",
      }),
    ),
    HttpApiEndpoint.get("receipt", `${path}/:receiptId`, {
      params: { receiptId: Schema.String },
      success: jsonSuccess(MessageReceipt),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Get a message receipt and its current state",
        description:
          "Only the original sender can read this receipt, with a current grant for the message type.",
      }),
    ),
  )
  .middleware(BrowserGuard);

const messageApi = HttpApi.make(apiIdentifier).add(messageGroup);

export function messageHandlers(
  transactions: TransactionService,
  permissions: MessagePermissions,
  capabilities: ReadonlySet<BpmnCapability>,
) {
  return HttpApiBuilder.group(messageApi, "messages", (handlers) =>
    handlers
      .handleRaw(
        "receive",
        browserHandler(
          (request: RequestContext<{ Body: typeof MessageDelivery.Type }>) =>
            transactions
              .run((tx) =>
                requireActorEffect(tx, request).pipe(
                  Effect.flatMap((sender) =>
                    receiveMessage(
                      tx,
                      sender,
                      permissions,
                      request.body,
                      capabilities,
                    ),
                  ),
                ),
              )
              .pipe(
                Effect.retry({
                  times: 3,
                  while: (error) =>
                    "_tag" in error && error._tag === "StorageConflict",
                }),
                Effect.mapError((error) => {
                  if (error instanceof HttpProblem || !("_tag" in error))
                    return startProblem(error);
                  switch (error._tag) {
                    case "MessageForbidden":
                      return new HttpProblem(
                        403,
                        "message-forbidden",
                        "Sender is not allowed to submit this message type",
                      );
                    case "MessageStartNotFound":
                      return new HttpProblem(
                        404,
                        "message-start-not-found",
                        "No current start for this message type",
                      );
                    case "MessageDeliveryConflict":
                      return new HttpProblem(
                        409,
                        "message-delivery-conflict",
                        "Message ID was already used with different content",
                      );
                    case "UnknownMessageCorrelation":
                      return new HttpProblem(
                        404,
                        "unknown-message-correlation",
                        "No matching outgoing message",
                      );
                    case "ConfirmationAlreadyReceived":
                      return new HttpProblem(
                        409,
                        "confirmation-already-received",
                        "An earlier confirmation already reserved this exchange",
                      );
                    case "MessageCorrelationClosed":
                      return new HttpProblem(
                        409,
                        "message-correlation-closed",
                        "The message exchange is closed",
                      );
                    case "InvalidStartData":
                      return new HttpProblem(
                        422,
                        "invalid-message-payload",
                        error.reason ??
                          "Payload does not match the message contract",
                      );
                    default:
                      return startProblem(error);
                  }
                }),
              ),
          { schema: MessageDelivery },
        ),
      )
      .handle(
        "receipt",
        browserHandler(
          (request: RequestContext<{ Params: { receiptId: string } }>) =>
            transactions
              .run((tx) =>
                requireActorEffect(tx, request).pipe(
                  Effect.flatMap((sender) =>
                    getMessageReceipt(
                      tx,
                      sender,
                      permissions,
                      request.params.receiptId,
                    ),
                  ),
                ),
              )
              .pipe(
                Effect.mapError((error) => {
                  if (error instanceof HttpProblem) return error;
                  switch (error._tag) {
                    case "MessageReceiptNotFound":
                      return new HttpProblem(
                        404,
                        "message-receipt-not-found",
                        "Message receipt not found",
                      );
                    case "MessageForbidden":
                      return new HttpProblem(
                        403,
                        "message-forbidden",
                        "Sender is not allowed to read this message type",
                      );
                    default:
                      return httpFailure(error);
                  }
                }),
              ),
        ),
      ),
  );
}
