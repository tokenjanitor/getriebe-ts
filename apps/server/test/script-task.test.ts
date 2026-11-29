import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PersistenceError } from "@getriebe/persistence";
import {
  EXPRESSION_SCRIPT_FORMAT,
  JAVASCRIPT_SCRIPT_FORMAT,
} from "@getriebe/workflow";
import { Effect } from "effect";
import { test } from "vitest";
import { launchCli, startCli } from "../../server-test/support/cli-fixture.ts";
import {
  type HttpClient,
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import type { ModelValidationReport } from "../src/models/validation.ts";
import {
  CommitUnknown,
  type TransactionService,
} from "../src/persistence/transactions.ts";
import { createServer, openStorage } from "./fixture.ts";

const xml = readFileSync(
  new URL("../../../packages/bpmn/fixtures/script-task.bpmn", import.meta.url),
  "utf8",
);

function javascriptModel(
  source = "return inputs.reviewVotes.every(vote => vote === true);",
) {
  return xml
    .replace(EXPRESSION_SCRIPT_FORMAT, JAVASCRIPT_SCRIPT_FORMAT)
    .replace("all(reviewVotes)", () =>
      source.replaceAll("&", "&amp;").replaceAll("<", "&lt;"),
    );
}

interface Issue {
  readonly type: string;
  readonly bpmnElementId: string;
  readonly detail?: string;
}

interface InstanceDetail {
  readonly versionId: string;
  readonly status: string;
  readonly data: { readonly approved?: boolean };
  readonly userTasks: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
  }[];
  readonly issues: readonly Issue[];
}

async function deploy(admin: HttpClient, model = xml) {
  return json<{ modelId: string; versionId: string }>(
    await admin("POST", "/deployments", model),
    201,
  );
}

async function start(
  requester: HttpClient,
  modelId: string,
  votes?: readonly boolean[],
) {
  const { id } = await json<{ id: string }>(
    await requester("POST", `/models/${modelId}/instances`, {
      data: votes === undefined ? {} : { votes },
    }),
    201,
  );
  return id;
}

async function details(requester: HttpClient, id: string) {
  return json<InstanceDetail>(await requester("GET", `/instances/${id}`));
}

async function claim(requester: HttpClient, id: string) {
  const path = `/tasks/${id}`;
  await json(await requester("POST", `${path}/claim`));
  const { currentAttempt } = await json<{
    currentAttempt: { id: string; inputs?: object };
  }>(await requester("GET", path));
  return currentAttempt;
}

function complete(requester: HttpClient, id: string, attemptId: string) {
  return requester("POST", `/tasks/${id}/complete`, { attemptId, result: {} });
}

function onlyTask(detail: InstanceDetail, bpmnElementId: string) {
  assert.equal(detail.userTasks.length, 1);
  const [task] = detail.userTasks;
  assert.equal(task?.bpmnElementId, bpmnElementId);
  return task.id;
}

test("advertises the expression script capability and diagnoses rejected scripts at preflight", async (t) => {
  const admin = await signIn(await startCli(t), "admin");
  const { features } = await json<{
    features: { id: string; status: string }[];
  }>(await admin("GET", "/capabilities"));
  assert.equal(
    features.find(({ id }) => id === "script-task-expression")?.status,
    "supported",
  );
  assert.equal(
    features.find(({ id }) => id === "script-task-javascript")?.status,
    "unsupported",
  );
  const valid = await json<ModelValidationReport>(
    await admin("POST", "/model-validations", xml),
  );
  assert.equal(valid.deployable, true);
  assert.ok(valid.behavioralChecks.length > 0);
  for (const check of valid.behavioralChecks) {
    assert.equal(check.result, "proven");
    assert.ok(
      check.assumptions.some((line) =>
        line.startsWith(
          "A Script Task is one successful automatic transition.",
        ),
      ),
    );
  }

  for (const [invalid, code] of [
    [xml.replace("all(reviewVotes)", "all("), "invalid-script"],
    [xml.replace("all(reviewVotes)", "all(votes)"), "invalid-script"],
    [xml.replace("all(reviewVotes)", "reviewVotes"), "invalid-script"],
    [
      xml.replace("application/vnd.getriebe.expression-v1", "text/javascript"),
      "missing-capability",
    ],
    [
      xml.replace(
        "<bpmn:sourceRef>votes</bpmn:sourceRef>",
        "<bpmn:sourceRef>approved</bpmn:sourceRef>",
      ),
      "invalid-data-association",
    ],
  ] as const) {
    const report = await json<ModelValidationReport>(
      await admin("POST", "/model-validations", invalid),
    );
    assert.equal(report.deployable, false);
    assert.ok(
      report.diagnostics.some(
        (issue) => issue.code === code && issue.elementId === "evaluateVotes",
      ),
      JSON.stringify(report),
    );
    await problem(
      await admin("POST", "/deployments", invalid),
      422,
      "invalid-model",
    );
  }
});

durableStorageSuite("Script Tasks", (storage) => {
  for (const javascriptScripts of [false, true]) {
    test(`${javascriptScripts ? "JavaScript" : "Getriebe expression"} rolls back output and next activity together and resumes once with the original version`, async (t) => {
      const database = await storage(t);
      const store = await openStorage(database);
      t.onTestFinished(store.close);
      const lost = new CommitUnknown({
        cause: new PersistenceError(
          "commit-unknown",
          "forced loss of transaction outcome",
        ),
      });
      let rollbackInstance: string | undefined;
      let rollbacks = 0;
      const transactions: TransactionService = {
        run(work) {
          return store.transactions.run((tx) =>
            Effect.gen(function* () {
              let changed = false;
              const result = yield* work({
                ...tx,
                put(namespace, id, value) {
                  if (
                    namespace === "process-instances" &&
                    id === rollbackInstance
                  )
                    changed = true;
                  return tx.put(namespace, id, value);
                },
              });
              if (changed) {
                rollbacks++;
                return yield* lost;
              }
              return result;
            }),
          );
        },
      };
      const first = await createServer({
        transactions,
        ...(javascriptScripts ? { javascriptScripts: { timeoutMs: 100 } } : {}),
      });
      t.onTestFinished(first.close);
      const firstOrigin = await first.listen({ host: "127.0.0.1", port: 0 });
      const admin = await signIn(firstOrigin, "admin");
      const requester = await signIn(firstOrigin, "requester");
      const v1 = await deploy(
        admin,
        javascriptScripts ? javascriptModel() : xml,
      );
      const id = await start(requester, v1.modelId, [true, false]);
      const before = await details(requester, id);
      const submit = onlyTask(before, "submitVotes");
      const attempt = await claim(requester, submit);
      const claimed = await details(requester, id);
      assert.equal(claimed.data.approved, undefined);

      rollbackInstance = id;
      await problem(
        await complete(requester, submit, attempt.id),
        503,
        "commit-unknown",
      );
      rollbackInstance = undefined;
      assert.equal(rollbacks, 1);
      assert.deepEqual(await details(requester, id), claimed);

      const v2 = await deploy(
        admin,
        javascriptScripts
          ? javascriptModel("return true;")
          : xml.replace("all(reviewVotes)", "true"),
      );
      assert.equal(v2.modelId, v1.modelId);
      assert.notEqual(v2.versionId, v1.versionId);
      await first.close();
      await store.close();

      const second = launchCli(t, database, {
        examples: false,
        javascriptScripts,
      });
      const secondRequester = await signIn(await second.origin(), "requester");
      assert.deepEqual(await details(secondRequester, id), claimed);
      await json(await complete(secondRequester, submit, attempt.id));
      const committed = await details(secondRequester, id);
      assert.equal(committed.versionId, v1.versionId);
      assert.equal(committed.data.approved, false);
      const read = onlyTask(committed, "readApproval");

      // Verify true with the original script as well, so the revised version cannot mask a result.
      const { id: unanimous } = await json<{ id: string }>(
        await secondRequester("POST", `/models/${v1.modelId}/instances`, {
          versionId: v1.versionId,
          data: { votes: [true, true] },
        }),
        201,
      );
      const unanimousSubmit = onlyTask(
        await details(secondRequester, unanimous),
        "submitVotes",
      );
      const unanimousAttempt = await claim(secondRequester, unanimousSubmit);
      await json(
        await complete(secondRequester, unanimousSubmit, unanimousAttempt.id),
      );
      const unanimousResult = await details(secondRequester, unanimous);
      assert.equal(unanimousResult.data.approved, true);
      onlyTask(unanimousResult, "readApproval");
      await second.stop();

      const third = launchCli(t, database, {
        examples: false,
        javascriptScripts,
      });
      const thirdRequester = await signIn(await third.origin(), "requester");
      assert.deepEqual(await details(thirdRequester, id), committed);
      await problem(
        await complete(thirdRequester, submit, attempt.id),
        409,
        "task-not-open",
      );
      const readAttempt = await claim(thirdRequester, read);
      assert.deepEqual(readAttempt.inputs, { approval: false });
      await json(await complete(thirdRequester, read, readAttempt.id));
      assert.equal((await details(thirdRequester, id)).status, "completed");
    });
  }

  test("retains missing-input failure at the Script Task across restart", async (t) => {
    const database = await storage(t);
    const first = launchCli(t, database, { examples: false });
    const origin = await first.origin();
    const requester = await signIn(origin, "requester");
    const { modelId } = await deploy(await signIn(origin, "admin"));
    const id = await start(requester, modelId);
    const submit = onlyTask(await details(requester, id), "submitVotes");
    const attempt = await claim(requester, submit);
    await json(await complete(requester, submit, attempt.id));

    const failed = await details(requester, id);
    assert.equal(failed.status, "active");
    assert.equal(failed.data.approved, undefined);
    assert.deepEqual(failed.userTasks, []);
    assert.equal(failed.issues.length, 1);
    const [issue] = failed.issues;
    assert.ok(issue);
    assert.match(issue.type, /\/script-task-error$/u);
    assert.equal(issue.bpmnElementId, "evaluateVotes");
    assert.match(issue.detail ?? "", /reviewVotes/u);
    await first.stop();

    const second = launchCli(t, database, { examples: false });
    const restoredOrigin = await second.origin();
    const restoredRequester = await signIn(restoredOrigin, "requester");
    assert.deepEqual(await details(restoredRequester, id), failed);
    const admin = await signIn(restoredOrigin, "admin");
    const { items } = await json<{
      items: readonly (Issue & { instanceId: string })[];
    }>(await admin("GET", "/admin/problems"));
    assert.deepEqual(
      items.map(({ type, bpmnElementId, instanceId }) => ({
        type,
        bpmnElementId,
        instanceId,
      })),
      [{ type: issue.type, bpmnElementId: "evaluateVotes", instanceId: id }],
    );
  });
});

test("JavaScript opt-in enables preflight and bounds the call, result copy and microtasks", async (t) => {
  const run = launchCli(
    t,
    { kind: "sqlite", path: ":memory:" },
    {
      examples: false,
      javascriptScripts: true,
      javascriptTimeoutMs: 50,
    },
  );
  const origin = await run.origin();
  const admin = await signIn(origin, "admin");
  const requester = await signIn(origin, "requester");
  const { features } = await json<{
    features: { id: string; status: string }[];
  }>(await admin("GET", "/capabilities"));
  assert.equal(
    features.find(({ id }) => id === "script-task-javascript")?.status,
    "supported",
  );
  const valid = await json<ModelValidationReport>(
    await admin("POST", "/model-validations", javascriptModel()),
  );
  assert.equal(valid.deployable, true);

  const badSyntax = javascriptModel("return (;");
  const invalid = await json<ModelValidationReport>(
    await admin("POST", "/model-validations", badSyntax),
  );
  assert.equal(invalid.deployable, false);
  assert.ok(
    invalid.diagnostics.some(
      ({ code, elementId }) =>
        code === "invalid-script" && elementId === "evaluateVotes",
    ),
  );
  await problem(
    await admin("POST", "/deployments", badSyntax),
    422,
    "invalid-model",
  );

  for (const [source, message] of [
    ['throw new Error("failed");', /threw an exception/u],
    ['return "yes";', /Expected a boolean/u],
    ["return Promise.resolve(true);", /synchronously/u],
    ['return Promise.reject(new Error("failed"));', /synchronously/u],
    ["while (true) {}", /timed out/u],
    [
      "Promise.resolve().then(() => { while (true) {} }); return true;",
      /timed out/u,
    ],
    [
      'return Object.defineProperty([true], "0", { get() { while (true) {} } });',
      /timed out/u,
    ],
  ] as const) {
    const { modelId } = await deploy(admin, javascriptModel(source));
    const id = await start(requester, modelId, [true, true]);
    const submit = onlyTask(await details(requester, id), "submitVotes");
    const attempt = await claim(requester, submit);
    await json(await complete(requester, submit, attempt.id));
    const failed = await details(requester, id);
    assert.equal(failed.status, "active");
    assert.equal(failed.data.approved, undefined);
    assert.deepEqual(failed.userTasks, []);
    assert.equal(failed.issues.length, 1);
    const [issue] = failed.issues;
    assert.ok(issue);
    assert.equal(issue.bpmnElementId, "evaluateVotes");
    assert.match(issue.type, /\/script-task-error$/u);
    assert.match(issue.detail ?? "", message, source);
  }
});

durableStorageSuite("disabled JavaScript Script Tasks", (storage) => {
  test("an already deployed model records a problem when JavaScript is disabled before activation", async (t) => {
    const database = await storage(t);
    const first = launchCli(t, database, {
      examples: false,
      javascriptScripts: true,
    });
    const origin = await first.origin();
    const requester = await signIn(origin, "requester");
    const { modelId, versionId } = await deploy(
      await signIn(origin, "admin"),
      javascriptModel(),
    );
    const id = await start(requester, modelId, [true, false]);
    const submit = onlyTask(await details(requester, id), "submitVotes");
    const attempt = await claim(requester, submit);
    await first.stop();

    const second = launchCli(t, database, { examples: false });
    const restarted = await signIn(await second.origin(), "requester");
    await json(await complete(restarted, submit, attempt.id));
    const failed = await details(restarted, id);
    assert.equal(failed.versionId, versionId);
    assert.equal(failed.data.approved, undefined);
    assert.deepEqual(failed.userTasks, []);
    assert.equal(failed.issues.length, 1);
    assert.equal(failed.issues[0]?.bpmnElementId, "evaluateVotes");
    assert.match(
      failed.issues[0]?.detail ?? "",
      /text\/javascript is disabled/u,
    );
  });
});
