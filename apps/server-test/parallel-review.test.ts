import assert from "node:assert/strict";
import { test } from "vitest";
import { startCli } from "./support/cli-fixture.ts";
import { json, signIn } from "./support/http-client.ts";
import { parallelReviewXml } from "./support/parallel-order.ts";
import { sqliteStorage } from "./support/storage-fixture.ts";

interface WorkItem {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly state: string;
  readonly role: { readonly key: string };
  readonly multiInstance?: {
    readonly item: string;
    readonly index: number;
    readonly roundId: string;
  };
}

test("different reviewers complete the same order round through the HTTP worklist", async (t) => {
  const origin = await startCli(t, await sqliteStorage(t));
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const roles = [
    { key: "budget-reviewer", name: "Budget reviewer" },
    { key: "purchasing-reviewer", name: "Purchasing reviewer" },
    { key: "compliance-reviewer", name: "Compliance reviewer" },
  ];
  for (const [{ key, name }, username] of roles.map(
    (role, index) => [role, `reviewer-${index}`] as const,
  )) {
    if (key === "compliance-reviewer") {
      const { validation } = await json<{
        validation: { diagnostics: { code: string; message: string }[] };
      }>(await admin("POST", "/deployments", parallelReviewXml), 422);
      assert.ok(
        validation.diagnostics.some(
          ({ code, message }) =>
            code === "unknown-model-role" && message.includes(key),
        ),
      );
    }
    await json(await admin("POST", "/roles", { key, name }), 201);
    await json(
      await admin("POST", "/users", {
        username,
        password: username,
        roles: [key],
      }),
      201,
    );
  }
  const budget = await signIn(origin, "reviewer-0");
  const purchasing = await signIn(origin, "reviewer-1");
  const compliance = await signIn(origin, "reviewer-2");
  const { modelId, versionId } = await json<{
    modelId: string;
    versionId: string;
  }>(await admin("POST", "/deployments", parallelReviewXml), 201);
  const { schema } = await json<{
    schema: { properties: Record<string, unknown> };
  }>(await admin("GET", `/model-versions/${versionId}/start-data-schema`));
  assert.deepEqual(schema.properties.reviewKinds, {
    type: "array",
    items: { type: "string" },
    "x-getriebe-type": "string-list",
  });
  assert.equal(schema.properties.reviewVotes, undefined);

  const startPath = `/models/${modelId}/instances`;
  for (const [data, message] of [
    [{ amount: "125.50" }, /nonempty string list/],
    [{ reviewKinds: [], amount: "125.50" }, /nonempty string list/],
    [{ reviewKinds: ["budget", "unknown"], amount: "125.50" }, /unknown/],
    [{ reviewKinds: ["budget", "budget"], amount: "125.50" }, /Duplicate/],
    [{ reviewKinds: ["budget", false], amount: "125.50" }, /Start data/],
    [
      {
        reviewKinds: ["budget", "einkauf"],
        reviewVotes: [true, true],
        amount: "125.50",
      },
      /Start data/,
    ],
  ] as const) {
    const invalid = await json<{ title: string }>(
      await requester("POST", startPath, { versionId, data }),
      422,
    );
    assert.match(invalid.title, message);
  }
  assert.deepEqual(
    (await json<{ items: unknown[] }>(await budget("GET", "/worklist"))).items,
    [],
  );
  const kinds = ["budget", "einkauf", "compliance"];
  for (const [size, purchasingVote] of [
    [2, true],
    [2, false],
    [3, true],
    [3, false],
  ] as const) {
    const { id } = await json<{ id: string }>(
      await requester("POST", startPath, {
        versionId,
        data: { reviewKinds: kinds.slice(0, size), amount: "125.50" },
      }),
      201,
    );
    const worklist = `/worklist?instanceId=${id}`;
    const path = `/instances/${id}`;
    const details = async () =>
      json<{
        status: string;
        data: Record<string, unknown>;
        userTasks: WorkItem[];
      }>(await requester("GET", path));
    const vote = async (
      actor: typeof budget,
      item: string,
      index: number,
      verdict: boolean,
    ) => {
      const { items } = await json<{ items: WorkItem[] }>(
        await actor("GET", worklist),
      );
      assert.equal(items.length, 1);
      const task = items[0];
      assert.ok(task?.multiInstance);
      assert.equal(task.bpmnElementId, "reviewOrder");
      assert.equal(task.role.key, roles[index]?.key);
      assert.equal(task.multiInstance.index, index);
      assert.equal(task.multiInstance.item, item);
      const taskPath = `/tasks/${task.id}`;
      await json(await actor("POST", `${taskPath}/claim`));
      const { currentAttempt } = await json<{
        currentAttempt: {
          id: string;
          inputs: object;
          resultSchema: { properties: object };
        };
      }>(await actor("GET", taskPath));
      assert.deepEqual(currentAttempt.inputs, {
        amount: "125.5",
        reviewKind: item,
      });
      assert.deepEqual(currentAttempt.resultSchema.properties, {
        reviewVote: { type: "boolean" },
      });
      await json(
        await actor("POST", `${taskPath}/complete`, {
          attemptId: currentAttempt.id,
          result: { reviewVote: verdict },
        }),
      );
      return task.multiInstance.roundId;
    };

    const first = await vote(purchasing, "einkauf", 1, purchasingVote);
    const partial = await details();
    assert.equal(partial.status, "active");
    assert.equal(partial.data.reviewVotes, undefined);
    assert.deepEqual(
      partial.userTasks.map(({ multiInstance }) => multiInstance?.item).sort(),
      size === 2 ? ["budget"] : ["budget", "compliance"],
    );
    if (size === 3)
      assert.equal(await vote(compliance, "compliance", 2, true), first);
    assert.equal(await vote(budget, "budget", 0, true), first);

    const final = await details();
    assert.deepEqual(final.data.reviewVotes, [
      true,
      purchasingVote,
      ...(size === 3 ? [true] : []),
    ]);
    assert.equal(final.status, purchasingVote ? "completed" : "active");
    assert.equal(
      final.userTasks.some(
        ({ bpmnElementId, state }) =>
          bpmnElementId === "reviseOrder" && state === "open",
      ),
      !purchasingVote,
    );
  }
});
