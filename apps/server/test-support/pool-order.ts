import assert from "node:assert/strict";
import { type HttpClient, json, signIn } from "./http-client.ts";
import { orderApprovalXml } from "./workflow-fixtures.ts";

export interface PoolTask {
  id: string;
  versionId: string;
  state: string;
  assignee?: { id: string };
  currentAttempt: { id: string; inputs: Record<string, unknown> };
}

export async function profile(client: HttpClient) {
  return await json<{ user: { id: string }; roles: string[] }>(
    await client("GET", "/profile"),
  );
}

export async function startPoolOrder(origin: string) {
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const reviewer = await signIn(origin, "reviewer");
  const { modelId, versionId } = await json<{
    modelId: string;
    versionId: string;
  }>(await admin("POST", "/deployments", orderApprovalXml), 201);
  const { id } = await json<{ id: string }>(
    await requester("POST", `/models/${modelId}/instances`, {
      versionId,
      data: { amount: "23" },
    }),
    201,
  );
  const instancePath = `/instances/${id}`;
  const worklistPath = `/worklist?instanceId=${id}`;
  const {
    items: [item],
  } = await json<{ items: { id: string }[] }>(
    await reviewer("GET", worklistPath),
  );
  assert.ok(item);
  const taskPath = `/tasks/${item.id}`;
  const task = await json<PoolTask>(await reviewer("GET", taskPath));
  const attemptPath = `${taskPath}/attempts/${task.currentAttempt.id}`;
  const historyPath = `${taskPath}/history`;
  const completion = {
    attemptId: task.currentAttempt.id,
    result: { approved: true },
  };
  return {
    admin,
    requester,
    reviewer,
    instancePath,
    worklistPath,
    taskPath,
    attemptPath,
    historyPath,
    task,
    completion,
    claim: (client: HttpClient = reviewer) =>
      client("POST", `${taskPath}/claim`),
    complete: (client: HttpClient = reviewer) =>
      client("POST", `${taskPath}/complete`, completion),
    history: async () =>
      (
        await json<{
          items: { event: string; reason?: string; actor?: { id: string } }[];
        }>(await admin("GET", historyPath))
      ).items,
  };
}
