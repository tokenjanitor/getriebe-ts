import assert from "node:assert/strict";
import { test } from "vitest";
import {
  cookieFrom,
  csrf,
  json,
  login,
  problem,
  request,
  sessionHeaders,
  signIn,
} from "../../server-test/support/http-client.ts";
import { orderApprovalXml } from "../../server-test/support/workflow-fixtures.ts";
import { listen } from "./server-fixture.ts";

const storage = { kind: "sqlite", path: ":memory:" } as const;

test("the Node adapter accepts only UTF-8 XML submissions and returns the original bytes", async (t) => {
  const { origin } = await listen(t, { storage });
  const signedIn = await login(origin, "admin", "admin");
  assert.equal(signedIn.status, 200, await signedIn.text());
  const session = await csrf(origin, cookieFrom(signedIn));
  const post = (
    path: string,
    contentType: string,
    body: string | Uint8Array<ArrayBuffer>,
  ) =>
    request(origin, path, {
      method: "POST",
      headers: { ...sessionHeaders(session), "Content-Type": contentType },
      body,
    });

  await problem(
    await post("/deployments", "text/plain", orderApprovalXml),
    415,
    "unsupported-media-type",
  );
  // The malformed sequence occurs in a comment, so lossily decoding it would
  // produce a structurally deployable document instead of rejecting the bytes.
  const invalidBytes = new Uint8Array(
    Buffer.concat([
      Buffer.from("<!--"),
      Buffer.from([0xc3, 0x28]),
      Buffer.from(`-->${orderApprovalXml}`),
    ]),
  );
  await problem(
    await post("/deployments", "application/xml", invalidBytes),
    400,
    "invalid-xml",
  );

  const xml = `<!-- Größere Prüfung -->\r\n${orderApprovalXml}\r\n`;
  assert.equal(
    (
      await json<{ deployable: boolean }>(
        await post("/model-validations", "application/xml; charset=utf-8", xml),
      )
    ).deployable,
    true,
  );
  const adminHeaders = sessionHeaders(session);
  const models = await json<{ items: unknown[] }>(
    await request(origin, "/models", { headers: adminHeaders }),
  );
  assert.deepEqual(models.items, []);
  const deployment = await post("/deployments", "application/xml", xml);
  const { id, versionId } = await json<{ id: string; versionId: string }>(
    deployment,
    201,
  );
  assert.equal(deployment.headers.get("Location"), `/api/v1/deployments/${id}`);

  const bpmn = await request(origin, `/model-versions/${versionId}/bpmn`, {
    headers: adminHeaders,
  });
  assert.equal(bpmn.status, 200);
  assert.equal(
    bpmn.headers.get("Content-Type"),
    "application/xml; charset=utf-8",
  );
  assert.equal(bpmn.headers.get("Content-Security-Policy"), "sandbox");
  assert.equal(bpmn.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(bpmn.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(Buffer.from(await bpmn.arrayBuffer()), Buffer.from(xml));
});

test("registry access, version mutation, and process start use distinct grants", async (t) => {
  const { origin } = await listen(t, { storage });
  const admin = await signIn(origin, "admin");
  for (const [username, administrator, permissions] of [
    ["registry-admin", true, []],
    ["model-manager", false, ["model_manage"]],
  ] as const) {
    await json(
      await admin("POST", "/users", {
        username,
        password: username,
        administrator,
        permissions,
      }),
      201,
    );
  }
  const registryAdmin = await signIn(origin, "registry-admin");
  const modelManager = await signIn(origin, "model-manager");
  const requester = await signIn(origin, "requester");
  const reviewer = await signIn(origin, "reviewer");
  const deployment = await json<{
    id: string;
    modelId: string;
    versionId: string;
  }>(await modelManager("POST", "/deployments", orderApprovalXml), 201);
  const versionPath = `/model-versions/${deployment.versionId}`;
  const historyPath = `/models/${deployment.modelId}/history`;
  const startPath = `/models/${deployment.modelId}/instances`;
  const start = { versionId: deployment.versionId, data: { amount: "3" } };
  const deploymentPath = `/deployments/${deployment.id}`;

  await problem(
    await request(origin, "/capabilities"),
    401,
    "authentication-required",
  );
  await json(await reviewer("GET", "/capabilities"));
  await json(await registryAdmin("GET", deploymentPath));
  await json(await registryAdmin("GET", historyPath));
  await problem(
    await registryAdmin("POST", `${versionPath}/archive`),
    403,
    "forbidden",
  );
  await problem(await modelManager("POST", startPath, start), 403, "forbidden");
  await problem(
    await registryAdmin("POST", startPath, start),
    403,
    "forbidden",
  );

  await json(await requester("GET", versionPath));
  await problem(await requester("GET", deploymentPath), 403, "forbidden");
  await problem(await requester("GET", historyPath), 403, "forbidden");
  await problem(
    await reviewer("GET", versionPath),
    404,
    "model-version-not-found",
  );

  const { id } = await json<{ id: string }>(
    await requester("POST", startPath, start),
    201,
  );
  const archive = await modelManager("POST", `${versionPath}/archive`);
  assert.equal(archive.status, 204, await archive.text());
  await problem(
    await requester("POST", startPath, start),
    409,
    "model-version-archived",
  );

  // The reviewer's current assignment eligibility grants access to the exact
  // version already in use, even after it becomes unavailable for new starts.
  await json(await reviewer("GET", `/instances/${id}`));
  await json(await reviewer("GET", versionPath));
  await problem(await reviewer("GET", historyPath), 403, "forbidden");
});
