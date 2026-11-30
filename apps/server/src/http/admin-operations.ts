import { Clock, Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  OpenApi,
} from "effect/http-api";
import type {
  StorageFailure,
  StorageTransaction,
  TransactionService,
} from "../persistence/transactions.ts";
import {
  ageBand,
  ageBands,
  instanceExecution,
  listOpenActivities,
  operations,
} from "../services/operations-query.ts";
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  pageOf,
  pageQuery,
  problem,
  queryParameter,
} from "./api-support.ts";
import { requireActorEffect } from "./auth.ts";
import { modeledErrorBody } from "./instance-schema.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, httpEffect, httpFailure } from "./problems.ts";
import { scopePath } from "./task-schemas.ts";
import type { QueryValue, RequestContext } from "./transport.ts";

const activityBody = Schema.Struct({
  id: Schema.String,
  modelId: Schema.String,
  versionId: Schema.String,
  instanceId: Schema.String,
  bpmnElementId: Schema.String,
  name: Schema.optionalKey(Schema.String),
  modelName: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(["user", "service"]),
  state: Schema.String,
  openedAt: Schema.String,
  dueAt: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  assignee: Schema.optionalKey(Schema.String),
  scopePath,
});
const dashboardBody = Schema.Struct({
  asOf: Schema.String,
  activeInstances: Schema.Int,
  openProblems: Schema.Int,
  backlog: Schema.Array(
    Schema.Struct({
      modelId: Schema.String,
      versionId: Schema.String,
      bpmnElementId: Schema.String,
      name: Schema.optionalKey(Schema.String),
      modelName: Schema.optionalKey(Schema.String),
      counts: Schema.Struct({
        "under-hour": Schema.Int,
        "under-day": Schema.Int,
        "day-or-more": Schema.Int,
      }),
    }),
  ),
});
const executionBody = Schema.Struct({
  activities: Schema.Array(activityBody),
  modeledErrors: Schema.optionalKey(Schema.Array(modeledErrorBody)),
  waitingJoins: Schema.Array(
    Schema.Struct({
      bpmnElementId: Schema.String,
      arrived: Schema.Array(Schema.String),
      waitingFor: Schema.Array(Schema.String),
      scopePath,
    }),
  ),
});

const errors = [
  problem(401),
  problem(403),
  problem(409),
  problem(503),
] as const;
export const adminOperationsGroup = HttpApiGroup.make("adminOperations")
  .add(
    HttpApiEndpoint.get("dashboard", "/api/v1/admin/operations", {
      success: jsonSuccess(dashboardBody),
      error: errors,
    }).annotate(OpenApi.Summary, "Get the operations dashboard"),
    HttpApiEndpoint.get("activities", "/api/v1/admin/activities", {
      query: {
        ...pageQuery,
        versionId: queryParameter,
        bpmnElementId: queryParameter,
        kind: queryParameter,
        state: queryParameter,
        age: queryParameter,
        asOf: queryParameter,
      },
      success: jsonSuccess(pageOf(activityBody)),
      error: [problem(400), ...errors],
    }).annotateMerge(
      OpenApi.annotations({
        summary: "List open activities",
        description:
          "Use the returned asOf in ISO UTC format with nextCursor when requesting the next page. This keeps the age thresholds fixed while activities can still change. Filter kind by user or service. Filter state by open, claimed, waiting, running, failed, conflict, or unknown.",
      }),
    ),
    HttpApiEndpoint.get(
      "execution",
      "/api/v1/admin/instances/:instanceId/execution",
      {
        params: { instanceId: Schema.String },
        success: jsonSuccess(executionBody),
        error: [problem(404), ...errors],
      },
    ).annotate(OpenApi.Summary, "Get the execution view for an instance"),
  )
  .middleware(BrowserGuard)
  .annotate(OpenApi.Description, "Operations views require `admin`.");

const api = HttpApi.make(apiIdentifier).add(adminOperationsGroup);

interface ActivityQuery extends PageQuery {
  readonly versionId?: QueryValue;
  readonly bpmnElementId?: QueryValue;
  readonly kind?: QueryValue;
  readonly state?: QueryValue;
  readonly age?: QueryValue;
  readonly asOf?: QueryValue;
}

function filter(
  name: string,
  value: QueryValue | undefined,
  allowed?: readonly string[],
) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    (allowed && !allowed.includes(value))
  )
    throw new HttpProblem(
      400,
      "invalid-activity-filter",
      `Invalid ${name} filter`,
    );
  return value;
}

function activityFilters(query: ActivityQuery, now: number) {
  const timestamp = filter("asOf", query.asOf);
  const asOf = timestamp === undefined ? now : Date.parse(timestamp);
  if (
    !Number.isFinite(asOf) ||
    (timestamp !== undefined && new Date(asOf).toISOString() !== timestamp)
  )
    throw new HttpProblem(
      400,
      "invalid-activity-filter",
      "Invalid asOf filter",
    );
  return {
    versionId: filter("versionId", query.versionId),
    bpmnElementId: filter("bpmnElementId", query.bpmnElementId),
    kind: filter("kind", query.kind, ["user", "service"]),
    state: filter("state", query.state, [
      "open",
      "claimed",
      "waiting",
      "running",
      "failed",
      "conflict",
      "unknown",
    ]),
    age: filter("age", query.age, ageBands),
    timestamp,
    asOf,
  };
}

function runAdmin<A, E extends HttpProblem | StorageFailure, R>(
  transactions: TransactionService,
  request: RequestContext,
  read: (tx: StorageTransaction) => Effect.Effect<A, E, R>,
) {
  return transactions
    .run((tx) =>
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
        return yield* read(tx);
      }),
    )
    .pipe(Effect.mapError(httpFailure));
}

export function adminOperationsHandlers(transactions: TransactionService) {
  return HttpApiBuilder.group(api, "adminOperations", (group) =>
    group
      .handle(
        "dashboard",
        browserHandler((request) =>
          runAdmin(transactions, request, operations),
        ),
      )
      .handle(
        "activities",
        browserHandler(
          (request: RequestContext<{ Querystring: ActivityQuery }>) =>
            runAdmin(transactions, request, (tx) =>
              Effect.gen(function* () {
                const current = yield* Clock.currentTimeMillis;
                const filters = yield* httpEffect(() =>
                  activityFilters(request.query, current),
                );
                const items = yield* listOpenActivities(tx);
                const {
                  versionId,
                  bpmnElementId,
                  kind,
                  state,
                  age,
                  timestamp,
                  asOf,
                } = filters;
                return yield* httpEffect(() =>
                  paginate(
                    JSON.stringify([
                      "admin-activities",
                      versionId,
                      bpmnElementId,
                      kind,
                      state,
                      age,
                      timestamp,
                    ]),
                    items.filter(
                      (item) =>
                        (versionId === undefined ||
                          item.versionId === versionId) &&
                        (bpmnElementId === undefined ||
                          item.bpmnElementId === bpmnElementId) &&
                        (kind === undefined || item.kind === kind) &&
                        (state === undefined || item.state === state) &&
                        (timestamp === undefined ||
                          Date.parse(item.openedAt) <= asOf) &&
                        (age === undefined ||
                          ageBand(item.openedAt, asOf) === age),
                    ),
                    (item) => `${item.openedAt}/${item.kind}/${item.id}`,
                    request.query,
                  ),
                );
              }),
            ),
        ),
      )
      .handle(
        "execution",
        browserHandler(
          (request: RequestContext<{ Params: { instanceId: string } }>) =>
            runAdmin(transactions, request, (tx) =>
              Effect.gen(function* () {
                const body = yield* instanceExecution(
                  tx,
                  request.params.instanceId,
                );
                if (body === undefined)
                  return yield* Effect.fail(
                    new HttpProblem(
                      404,
                      "instance-not-found",
                      "Process instance not found",
                    ),
                  );
                return body;
              }),
            ),
        ),
      ),
  );
}
