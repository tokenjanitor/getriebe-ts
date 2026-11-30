import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  OpenApi,
} from "effect/http-api";
import type { Account } from "../auth/accounts.ts";
import type { MessageAdapter } from "../messages/adapter.ts";
import { Dispatch, getDispatch } from "../messages/dispatch.ts";
import {
  DispatchNotFound,
  DispatchTransitionRejected,
  finishDispatch,
  matchAdapter,
  outgoingMessage,
  retryDispatch,
} from "../messages/worker.ts";
import type {
  StorageFailure,
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  problem,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import { startProblem } from "./instances.ts";
import { HttpProblem } from "./problems.ts";
import type { RequestContext } from "./transport.ts";

const resource = "/api/v1/message-dispatches/:dispatchId";
const params = { dispatchId: Schema.String };
const errors = [
  problem(401),
  problem(403),
  problem(404),
  problem(409),
  problem(422),
  problem(503),
] as const;
const Evidence = Schema.Struct({
  reference: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(1024),
  ),
});

export const dispatchGroup = HttpApiGroup.make("messageDispatches")
  .add(
    HttpApiEndpoint.get("get", resource, {
      params,
      success: jsonSuccess(Dispatch),
      error: errors,
    }).annotate(OpenApi.Summary, "Get an outgoing message dispatch"),
    HttpApiEndpoint.post("retry", `${resource}/attempts`, {
      params,
      success: jsonSuccess(Dispatch),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Retry a failed outgoing dispatch",
        description:
          "Only an open dispatch in state failed can be retried. The retry keeps the same message ID. If the response is uncertain, read the dispatch and its attempt history before issuing another retry.",
      }),
    ),
    HttpApiEndpoint.post("accept", `${resource}/acceptance`, {
      params,
      payload: Evidence,
      success: jsonSuccess(Dispatch),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Confirm acceptance of an uncertain dispatch",
        description:
          "Submit an acceptance reference that the configured transport can verify. This records an already accepted delivery without resending it.",
      }),
    ),
  )
  .middleware(BrowserGuard)
  .annotate(OpenApi.Description, "Dispatch administration requires `admin`.");

const dispatchApi = HttpApi.make(apiIdentifier).add(dispatchGroup);

type DispatchError =
  | HttpProblem
  | StorageFailure
  | DispatchNotFound
  | DispatchTransitionRejected;
type DispatchRequest = { Params: { dispatchId: string } };

export function dispatchHandlers(
  transactions: TransactionService,
  adapters: ReadonlyMap<string, MessageAdapter>,
) {
  function asAdministrator<A, E>(
    request: RequestContext<DispatchRequest>,
    operation: (
      tx: StorageTransaction,
      actor: Account,
      dispatchId: string,
    ) => Effect.Effect<A, E>,
  ) {
    return transactions.run((tx) =>
      Effect.gen(function* () {
        const actor = yield* requireActorEffect(tx, request);
        if (!actor.permissions.includes("admin"))
          return yield* Effect.fail(
            new HttpProblem(
              403,
              "forbidden",
              "Administrator permission required",
            ),
          );
        const { dispatchId } = request.params;
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(dispatchId))
          return yield* new DispatchNotFound();
        return yield* operation(tx, actor, dispatchId);
      }),
    );
  }

  const read = Effect.fn("Messages.readDispatch")(function* (
    tx: StorageTransaction,
    id: string,
  ) {
    const dispatch = yield* getDispatch(tx, id);
    return dispatch ?? (yield* new DispatchNotFound());
  });

  function dispatchProblem(
    error: DispatchError | Effect.Error<ReturnType<typeof finishDispatch>>,
  ) {
    if (error instanceof DispatchNotFound)
      return new HttpProblem(
        404,
        "message-dispatch-not-found",
        "Message dispatch not found",
      );
    if (error instanceof DispatchTransitionRejected)
      return new HttpProblem(
        409,
        "message-dispatch-state-conflict",
        "Message dispatch does not allow this operation",
      );
    return startProblem(error);
  }

  return HttpApiBuilder.group(dispatchApi, "messageDispatches", (handlers) =>
    handlers
      .handle(
        "get",
        browserHandler((request: RequestContext<DispatchRequest>) =>
          asAdministrator(request, (tx, _actor, id) => read(tx, id)).pipe(
            Effect.mapError(dispatchProblem),
          ),
        ),
      )
      .handleRaw(
        "retry",
        browserHandler((request: RequestContext<DispatchRequest>) =>
          request.body !== undefined
            ? Effect.fail(
                new HttpProblem(
                  400,
                  "unexpected-body",
                  "This operation takes no request body",
                ),
              )
            : asAdministrator(request, (tx, actor, id) =>
                retryDispatch(tx, id, actor.id),
              ).pipe(Effect.mapError(dispatchProblem)),
        ),
      )
      .handleRaw(
        "accept",
        browserHandler(
          (
            request: RequestContext<
              DispatchRequest & { Body: typeof Evidence.Type }
            >,
          ) =>
            Effect.gen(function* () {
              const dispatch = yield* asAdministrator(
                request,
                (tx, _actor, id) => read(tx, id),
              );
              if (dispatch.status !== "unknown" || dispatch.closed)
                return yield* new DispatchTransitionRejected();
              const verify = matchAdapter(adapters, dispatch)?.verifyAcceptance;
              const { reference } = request.body;
              if (
                !verify ||
                reference.trim() === "" ||
                !(yield* verify(outgoingMessage(dispatch), reference).pipe(
                  Effect.timeoutOrElse({
                    duration: "10 seconds",
                    orElse: () => Effect.succeed(false),
                  }),
                  Effect.catchCause(() => Effect.succeed(false)),
                ))
              )
                return yield* Effect.fail(
                  new HttpProblem(
                    422,
                    "unverified-message-acceptance",
                    "The adapter could not verify this transport acceptance",
                  ),
                );
              return yield* asAdministrator(request, (tx, actor) =>
                finishDispatch(
                  tx,
                  dispatch,
                  { status: "accepted", reference },
                  "unknown",
                  actor.id,
                ),
              );
            }).pipe(Effect.mapError(dispatchProblem)),
          { schema: Evidence },
        ),
      ),
  );
}
