import assert from "node:assert/strict";
import { test } from "vitest";

test("workspace entry points resolve to built modules", async () => {
  const entryPoints: readonly string[] = [
    import.meta.resolve("@getriebe/petri"),
    import.meta.resolve("@getriebe/server"),
  ];

  for (const entryPoint of entryPoints) {
    assert.ok(entryPoint.endsWith("/dist/index.js"));
  }

  await import("@getriebe/petri");
  const server = await import("@getriebe/server");
  assert.equal(typeof server.makeServer, "function");
  assert.ok(server.getriebeOpenApi().paths["/api/v1/health/ready"]?.get);
});
