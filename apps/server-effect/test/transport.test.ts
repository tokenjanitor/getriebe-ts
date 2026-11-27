import assert from "node:assert/strict";
import { once } from "node:events";
import { type ClientRequest, createServer, request } from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { Cookies, HttpRouter } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";
import { test } from "vitest";
import { csrf, sessionHeaders } from "../../server-test/support/http-client.ts";
import {
  BrowserGuard,
  browserGuard,
  browserHandler,
} from "../src/http/api-support.ts";
import { makeBrowserTransport } from "../src/http/transport.ts";

const api = HttpApi.make("upload-test").add(
  HttpApiGroup.make("test")
    .add(
      HttpApiEndpoint.get("csrf", "/api/v1/session/csrf", {
        success: HttpApiSchema.WithHeaders(
          Schema.Struct({ csrfToken: Schema.String }),
          { "set-cookie": Schema.String },
        ),
      }),
      HttpApiEndpoint.post("upload", "/api/v1/test", {
        success: HttpApiSchema.NoContent,
      }),
    )
    .middleware(BrowserGuard),
);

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
    const browser = yield* makeBrowserTransport(false, Effect.void);
    const handlers = HttpApiBuilder.group(api, "test", (group) =>
      group
        .handle(
          "csrf",
          browserHandler(({ session }) =>
            Effect.sync(() => {
              const cookie = session.signIn({
                userId: "test",
                sessionVersion: "test",
                expiresAt: Date.now() + 10_000,
              });
              return HttpApiSchema.withHeaders({
                body: { csrfToken: session.csrf() },
                headers: { "set-cookie": Cookies.serializeCookie(cookie) },
              });
            }),
          ),
        )
        .handleRaw(
          "upload",
          browserHandler(() =>
            Effect.sync(() => {
              handled = true;
            }),
          ),
        ),
    );
    const app = yield* HttpRouter.toHttpEffect(
      HttpApiBuilder.layer(api).pipe(
        Layer.provide(handlers),
        Layer.provide(browserGuard(browser)),
        Layer.provide(NodeHttpServer.layerHttpServices),
      ),
    );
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
