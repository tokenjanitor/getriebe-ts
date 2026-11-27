import assert from "node:assert/strict";
import { once } from "node:events";
import { type ClientRequest, createServer, request } from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Exit, Scope } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { test } from "vitest";
import { csrf, sessionHeaders } from "../../server-test/support/http-client.ts";
import { makeRoutes } from "../src/http/transport.ts";

test("listener shutdown interrupts an unfinished upload before its handler starts", async (t) => {
  let handled = false;
  const scope = Scope.makeUnsafe();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
  let upload: ClientRequest | undefined;
  t.onTestFinished(async () => {
    upload?.destroy();
    await close();
  });
  const scoped = Effect.gen(function* () {
    const routes = yield* makeRoutes(false, Effect.void);
    routes.get("/api/v1/session/csrf", ({ session }) =>
      Effect.sync(() => {
        session.signIn({
          userId: "test",
          sessionVersion: "test",
          expiresAt: Date.now() + 10_000,
        });
        return HttpServerResponse.jsonUnsafe({ csrfToken: session.csrf() });
      }),
    );
    routes.post("/api/v1/test", () =>
      Effect.sync(() => {
        handled = true;
        return HttpServerResponse.empty();
      }),
    );
    const app = yield* HttpRouter.toHttpEffect(routes.layer);
    const server = yield* NodeHttpServer.make(createServer, {
      host: "127.0.0.1",
      port: 0,
      gracefulShutdownTimeout: "50 millis",
    });
    yield* server.serve(app);
    return server.address;
  });
  const address = await Effect.runPromise(Scope.provide(scoped, scope));
  assert.equal(address._tag, "InetAddressV4");
  const origin = `http://127.0.0.1:${address.port}`;
  const session = await csrf(origin);
  const deadline = AbortSignal.timeout(2_000);
  upload = request(`${origin}/api/v1/test`, {
    method: "POST",
    headers: {
      ...sessionHeaders(session),
      "content-type": "application/json",
      "content-length": 400_000,
      expect: "100-continue",
    },
    signal: deadline,
  });
  const continued = once(upload, "continue");
  upload.flushHeaders();
  await continued;
  upload.on("error", () => {});

  // The client leaves its upload open. Only shutdown can close it promptly.
  const closed = Promise.withResolvers<void>();
  upload.once("close", closed.resolve);
  await close();
  await closed.promise;
  assert.equal(deadline.aborted, false);
  assert.equal(handled, false);
});
