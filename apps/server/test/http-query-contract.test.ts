import assert from "node:assert/strict";
import type { HttpApiClient } from "effect/http-api";
import { expectTypeOf, test } from "vitest";
import {
  problem,
  request,
  signIn,
} from "../../server-test/support/http-client.ts";
import { type getriebeApi, getriebeOpenApi } from "../src/index.ts";
import { listen } from "./fixture.ts";

type Client = HttpApiClient.ForApi<typeof getriebeApi>;
type WorklistQuery = NonNullable<
  Parameters<Client["worklist"]["list"]>[0]["query"]
>;

type ActivityQuery = NonNullable<
  Parameters<Client["adminOperations"]["activities"]>[0]["query"]
>;

test("public query parameters have scalar OpenAPI schemas and client types", () => {
  expectTypeOf<ActivityQuery["age"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<ActivityQuery["asOf"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<WorklistQuery["limit"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<WorklistQuery["roleKey"]>().toEqualTypeOf<string | undefined>();

  const parameters = Object.values(getriebeOpenApi().paths).flatMap(
    (path) =>
      path.get?.parameters.filter(({ in: location }) => location === "query") ??
      [],
  );
  assert.deepEqual([...new Set(parameters.map(({ name }) => name))].sort(), [
    "age",
    "asOf",
    "bpmnElementId",
    "cursor",
    "includeArchived",
    "instanceId",
    "kind",
    "limit",
    "modelId",
    "roleKey",
    "state",
    "status",
    "versionId",
  ]);
  for (const parameter of parameters) {
    const { description, ...schema } = parameter.schema as Record<
      string,
      unknown
    >;
    assert.deepEqual(schema, { type: "string" }, parameter.name);
    if (["limit", "cursor", "includeArchived"].includes(parameter.name))
      assert.ok(
        typeof description === "string" && description.trim(),
        `Missing description for ${parameter.name}`,
      );
  }
});

test("repeated worklist filters and cursors retain their original problem codes", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  const path = "/worklist?roleKey=first&roleKey=second";
  await problem(await request(origin, path), 401, "authentication-required");
  const admin = await signIn(origin, "admin");
  await problem(await admin("GET", path), 400, "invalid-filter");
  await problem(
    await admin("GET", "/worklist?cursor=first&cursor=second"),
    400,
    "invalid-cursor",
  );
});
