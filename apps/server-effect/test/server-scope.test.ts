import assert from "node:assert/strict";
import { Effect } from "effect";
import { test } from "vitest";
import { makeServer } from "../src/index.ts";

test("a native server handle cannot listen after its scope closes", async () => {
  const app = await Effect.runPromise(
    makeServer({ storage: { kind: "sqlite", path: ":memory:" } }).pipe(
      Effect.scoped,
    ),
  );
  await assert.rejects(
    Effect.runPromise(app.listen({ host: "127.0.0.1", port: 0 })),
    /Server already started or closed/,
  );
});
