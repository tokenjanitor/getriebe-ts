import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { NodeRuntime } from "@effect/platform-node";
import { makeServer } from "@getriebe/server";
import { Console, Effect } from "effect";
import { createServer as createViteServer } from "vite";
import { json, signIn } from "../../server-test/support/http-client.ts";
import {
  orderData,
  sequentialReviewXml,
  setupPurchasingReviewers,
} from "../../server-test/support/sequential-order.ts";

const demo = Effect.gen(function* () {
  const server = yield* makeServer({
    storage: { kind: "sqlite", path: ":memory:" },
    examples: false,
    secureCookies: false,
  });
  const origin = yield* server.listen({ host: "127.0.0.1", port: 0 });
  const id = yield* Effect.promise(async () => {
    const admin = await setupPurchasingReviewers(origin);
    const { modelId } = await json<{ modelId: string }>(
      await admin("POST", "/deployments", sequentialReviewXml),
      201,
    );
    const requester = await signIn(origin, "requester");
    const instance = await json<{ id: string }>(
      await requester("POST", `/models/${modelId}/instances`, {
        data: { ...orderData, orderPositions: ["Pos-10", "Pos-20", "Pos-30"] },
      }),
      201,
    );
    return instance.id;
  });
  process.env.GETRIEBE_API_ORIGIN = origin;
  const worklist = yield* Effect.acquireRelease(
    Effect.promise(() =>
      createViteServer({
        root: fileURLToPath(
          new URL("../../../client/apps/worklist-lab/", import.meta.url),
        ),
      }),
    ),
    (vite) => Effect.promise(() => vite.close()),
  );
  yield* Effect.promise(() => worklist.listen());
  const url = worklist.resolvedUrls?.local[0];
  assert.ok(url, "Worklist must listen on a local URL");
  yield* Console.log(`Worklist: ${url}`);
  yield* Console.log(`Order instance: ${id}`);
  yield* Console.log(
    "Sign in as purchasing-1 or purchasing-2. The passwords match the usernames.",
  );
  return yield* Effect.never;
});

NodeRuntime.runMain(Effect.scoped(demo));
