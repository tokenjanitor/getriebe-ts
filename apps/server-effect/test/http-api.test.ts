import assert from "node:assert/strict";
import { Effect, Exit, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient, OpenApi } from "effect/http-api";
import { test } from "vitest";
import { browserSessionApi } from "../src/http/auth.ts";
import { listen } from "./fixture.ts";

test("the native HttpApi client reads session headers and decodes Getriebe problems", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(browserSessionApi, {
        baseUrl: origin,
      });
      const csrf = yield* client.session.csrf();
      assert.equal(csrf.headers["cache-control"], "no-store");
      assert.ok(csrf.body.csrfToken.length > 0);
      const denied = yield* Effect.exit(client.session.profile());
      const failure = Exit.findErrorOption(denied);
      assert.deepEqual(
        failure,
        Option.some({
          type: "https://tokenjanitor.github.io/getriebe/problems/authentication-required",
          title: "Authentication required",
          status: 401,
        }),
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  const spec = OpenApi.fromApi(browserSessionApi);
  assert.ok(
    spec.paths["/api/v1/login"]?.post?.requestBody?.content["application/json"],
  );
});
