import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type HttpClient, json, signIn } from "./http-client.ts";

export const parallelReviewXml = readFileSync(
  new URL(
    "../../server/examples/order-approval-with-parallel-reviews.bpmn",
    import.meta.url,
  ),
  "utf8",
);

export function parallelReviewWithCompletion(source = "reviewVote = false") {
  return parallelReviewXml.replace(
    "</bpmn:multiInstanceLoopCharacteristics>",
    '<bpmn:completionCondition xsi:type="bpmn:tFormalExpression">' +
      source +
      "</bpmn:completionCondition></bpmn:multiInstanceLoopCharacteristics>",
  );
}

const reviewRoles = {
  budget: "budget-reviewer",
  einkauf: "purchasing-reviewer",
  compliance: "compliance-reviewer",
} as const;

export type ReviewKind = keyof typeof reviewRoles;

type ScopePath = readonly { id: string; bpmnElementId: string }[];

interface WorkItem {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly state: string;
  readonly role: { readonly key: string };
  readonly dueAt?: string;
  readonly scopePath?: ScopePath;
  readonly multiInstance?: {
    readonly item: string;
    readonly index: number;
    readonly roundId: string;
  };
}

export interface Attempt {
  readonly id: string;
  readonly state: string;
  readonly inputs: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
}

export async function setupParallelReviewers(origin: string) {
  const admin = await signIn(origin, "admin");
  for (const [item, role] of Object.entries(reviewRoles)) {
    await json(await admin("POST", "/roles", { key: role, name: role }), 201);
    await json(
      await admin("POST", "/users", {
        username: item,
        password: item,
        roles: [role],
      }),
      201,
    );
  }
  return admin;
}

export async function newParallelOrder(
  origin: string,
  reviewKinds: readonly ReviewKind[] = ["budget", "einkauf"],
  xml = parallelReviewXml,
) {
  const admin = await setupParallelReviewers(origin);
  const { modelId } = await json<{ modelId: string }>(
    await admin("POST", "/deployments", xml),
    201,
  );
  const requester = await signIn(origin, "requester");
  const { id } = await json<{ id: string }>(
    await requester("POST", `/models/${modelId}/instances`, {
      data: { reviewKinds, amount: "125.5" },
    }),
    201,
  );
  return openParallelOrder(origin, id);
}

export async function openParallelOrder(origin: string, id: string) {
  const order = await openReviewOrder(origin, id);
  const reviewer = (kind: ReviewKind) => signIn(origin, kind);
  const member = async (kind: ReviewKind) => {
    const detail = await order.details();
    const found = detail.userTasks.find(
      ({ multiInstance }) => multiInstance?.item === kind,
    );
    assert.ok(found?.multiInstance);
    assert.equal(found.role.key, reviewRoles[kind]);
    return { ...found, multiInstance: found.multiInstance };
  };
  return { ...order, reviewer, member };
}

export async function openReviewOrder(origin: string, id: string) {
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const details = async () =>
    json<{
      data: Record<string, unknown>;
      userTasks: WorkItem[];
      serviceTasks: { state: string; scopePath?: ScopePath }[];
      status: string;
      versionId: string;
      issues: readonly {
        type: string;
        bpmnElementId?: string;
        taskId?: string;
      }[];
      decisionHistory?: readonly {
        readonly executionId: string;
        readonly bpmnElementId: string;
        readonly decisionTableId: string;
        readonly ruleId: string;
        readonly scopePath?: ScopePath;
      }[];
    }>(await admin("GET", `/instances/${id}`));
  const claim = async (actor: HttpClient, taskId: string) => {
    const { currentAttempt } = await json<{ currentAttempt: Attempt }>(
      await actor("POST", `/tasks/${taskId}/claim`),
    );
    return currentAttempt;
  };
  const complete = (
    actor: HttpClient,
    taskId: string,
    attemptId: string,
    result: object,
  ) => actor("POST", `/tasks/${taskId}/complete`, { attemptId, result });
  const history = async (taskId: string) =>
    (
      await json<{
        items: {
          event: string;
          reason?: string;
          triggerActivityId?: string;
          result?: object;
          attemptId?: string;
          scopePath?: ScopePath;
        }[];
      }>(await admin("GET", `/tasks/${taskId}/history`))
    ).items;
  const attempt = async (taskId: string, attemptId: string) =>
    json<Attempt>(await admin("GET", `/tasks/${taskId}/attempts/${attemptId}`));
  return {
    id,
    admin,
    requester,
    details,
    claim,
    complete,
    history,
    attempt,
  };
}
