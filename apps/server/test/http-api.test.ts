import assert from "node:assert/strict";
import { Effect, Exit, Option, Ref } from "effect";
import {
  type Cookies,
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { test } from "vitest";
import {
  problem,
  request,
  sessionHeaders,
} from "../../server-test/support/http-client.ts";
import { getriebeApi, getriebeOpenApi } from "../src/index.ts";
import { listen } from "./fixture.ts";

test("the native HttpApi client reads session headers and decodes Getriebe problems", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(getriebeApi, {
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
});

test("OpenAPI describes the server surface and its browser requirements", () => {
  const spec = getriebeOpenApi();
  const methods = ["get", "post", "put", "patch", "delete"] as const;
  const routes = Object.entries(spec.paths).flatMap(([path, item]) =>
    methods
      .filter((method) => item[method] !== undefined)
      .map((method) => {
        const route = `${method.toUpperCase()} ${path}`;
        assert.ok(
          item[method]?.summary?.trim(),
          `Missing summary for ${route}`,
        );
        return route;
      }),
  );
  assert.deepEqual(
    routes.sort(),
    [
      "GET /admin/activities",
      "GET /admin/instances/{instanceId}/execution",
      "GET /admin/operations",
      "GET /admin/problems",
      "GET /capabilities",
      "GET /deployments/{deploymentId}",
      "GET /health/ready",
      "GET /instances",
      "GET /instances/{instanceId}",
      "GET /message-dispatches/{dispatchId}",
      "GET /messages/{receiptId}",
      "GET /model-versions/{versionId}",
      "GET /model-versions/{versionId}/bpmn",
      "GET /model-versions/{versionId}/schema-files",
      "GET /model-versions/{versionId}/start-data-schema",
      "GET /models",
      "GET /models/{modelId}",
      "GET /models/{modelId}/history",
      "GET /models/{modelId}/versions",
      "GET /profile",
      "GET /roles",
      "GET /roles/{roleKey}",
      "GET /service-tasks/{executionId}",
      "GET /service-tasks/{executionId}/attempts/{attemptId}",
      "GET /session/csrf",
      "GET /tasks/{taskId}",
      "GET /tasks/{taskId}/attempts/{attemptId}",
      "GET /tasks/{taskId}/history",
      "GET /users",
      "GET /users/{userId}",
      "GET /worklist",
      "POST /deployments",
      "POST /login",
      "POST /logout",
      "POST /message-dispatches/{dispatchId}/acceptance",
      "POST /message-dispatches/{dispatchId}/attempts",
      "POST /messages",
      "POST /model-validations",
      "POST /model-versions/{versionId}/archive",
      "POST /model-versions/{versionId}/reactivate",
      "POST /models/{modelId}/instances",
      "POST /profile/password",
      "POST /roles",
      "POST /service-tasks/{executionId}/attempts",
      "POST /tasks/{taskId}/attempts",
      "POST /tasks/{taskId}/claim",
      "POST /tasks/{taskId}/complete",
      "POST /tasks/{taskId}/release",
      "POST /users",
      "POST /users/{userId}/password",
      "PATCH /roles/{roleKey}",
      "PATCH /users/{userId}",
      "PUT /users/{userId}/roles",
      "DELETE /roles/{roleKey}",
      "DELETE /users/{userId}",
    ]
      .map((route) => route.replace(" /", " /api/v1/"))
      .sort(),
  );

  const loginOperation = spec.paths["/api/v1/login"]?.post;
  assert.ok(loginOperation?.requestBody?.content["application/json"]);
  assert.deepEqual(
    loginOperation.responses[200]?.headers?.["set-cookie"]?.required,
    true,
  );
  assert.equal(
    spec.paths["/api/v1/logout"]?.post?.responses[204]?.headers?.["set-cookie"]
      ?.required,
    true,
  );
  const csrfOperation = spec.paths["/api/v1/session/csrf"]?.get;
  assert.deepEqual(
    csrfOperation?.responses[200]?.headers?.["set-cookie"]?.required,
    false,
  );
  assert.ok(
    loginOperation.parameters.some(
      (parameter) => parameter.name === "X-CSRF-Token" && parameter.required,
    ),
  );
  assert.deepEqual(loginOperation.security, [{ sessionCookie: [] }]);
  assert.equal(spec.components.securitySchemes.sessionCookie?.type, "apiKey");
  assert.deepEqual(spec.paths["/api/v1/health/ready"]?.get?.security, []);

  const deploy = spec.paths["/api/v1/deployments"]?.post;
  assert.ok(deploy?.requestBody?.content["application/xml"]);
  assert.ok(deploy.requestBody?.content["application/json"]);
  assert.ok(
    spec.paths["/api/v1/messages"]?.post?.requestBody?.content[
      "application/json"
    ],
  );
  assert.ok(deploy.responses[201]?.headers?.location);
  assert.ok(deploy.responses[201]?.headers?.["cache-control"]);
  assert.ok(deploy.responses[422]?.content?.["application/problem+json"]);
  const bpmn = spec.paths["/api/v1/model-versions/{versionId}/bpmn"]?.get;
  assert.ok(bpmn?.responses[200]?.content?.["application/xml; charset=utf-8"]);
  assert.ok(bpmn.responses[200]?.headers?.["content-security-policy"]);
});

test("the generated client writes and reads a role with the browser session", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  const session = await Effect.runPromise(
    Effect.gen(function* () {
      const cookies = yield* Ref.make<readonly Cookies.Cookie[]>([]);
      const csrfToken = yield* Ref.make<string | undefined>(undefined);
      const client = yield* HttpApiClient.make(getriebeApi, {
        baseUrl: origin,
        transformClient: (client) =>
          client.pipe(
            HttpClient.withCookiesRef(cookies),
            HttpClient.mapRequestEffect((request) =>
              Ref.get(csrfToken).pipe(
                Effect.map((token) =>
                  token === undefined
                    ? request
                    : HttpClientRequest.setHeader(
                        request,
                        "x-csrf-token",
                        token,
                      ),
                ),
              ),
            ),
          ),
      });
      const initial = yield* client.session.csrf();
      assert.match(initial.headers["set-cookie"] ?? "", /^getriebe_session=/);
      yield* Ref.set(csrfToken, initial.body.csrfToken);
      const authenticated = yield* client.session.login({
        payload: { username: "admin", password: "admin" },
      });
      const rotated = authenticated.headers["set-cookie"];
      assert.ok(rotated);
      assert.match(rotated, /^getriebe_session=/);
      assert.notEqual(
        authenticated.headers["set-cookie"],
        initial.headers["set-cookie"],
      );
      const current = yield* client.session.csrf();
      assert.equal(current.headers["set-cookie"], undefined);
      assert.notEqual(current.body.csrfToken, initial.body.csrfToken);
      yield* Ref.set(csrfToken, current.body.csrfToken);

      const created = yield* client.administration.createRole({
        payload: { key: "api-test", name: "API test" },
      });
      assert.deepEqual(created.body, { key: "api-test", name: "API test" });
      assert.equal(created.headers.location, "/api/v1/roles/api-test");
      const result = yield* client.administration.getRole({
        params: { roleKey: "api-test" },
      });
      assert.deepEqual(result, created.body);
      const rejection = yield* Effect.exit(
        client.administration.getRole({
          params: { roleKey: "unknown-role" },
        }),
      );
      const missing = Exit.findErrorOption(rejection);
      assert.ok(Option.isSome(missing));
      assert.ok("status" in missing.value);
      assert.equal(missing.value.status, 404);
      const cookie = rotated.split(";")[0];
      assert.ok(cookie);
      return { cookie, csrfToken: current.body.csrfToken };
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  // Preserve authorization and Getriebe's specific pagination failure on
  // query values that reach the router as arrays.
  await problem(
    await request(origin, "/roles?limit=1&limit=2"),
    401,
    "authentication-required",
  );
  await problem(
    await request(origin, "/roles?limit=1&limit=2", {
      headers: sessionHeaders(session),
    }),
    400,
    "invalid-limit",
  );
});

test("the generated client can log in and out when Fetch hides Set-Cookie", async (t) => {
  const { origin } = await listen(t, {
    storage: { kind: "sqlite", path: ":memory:" },
  });
  let cookie: string | undefined;
  let csrfToken: string | undefined;
  const browserFetch: typeof fetch = async (input, init) => {
    const outgoing = new Request(input, init);
    assert.equal(new URL(outgoing.url).origin, origin);
    if (cookie !== undefined) outgoing.headers.set("cookie", cookie);
    const response = await fetch(outgoing);
    const update = response.headers.get("set-cookie");
    if (update !== null) {
      cookie = update.includes("Max-Age=0") ? undefined : update.split(";")[0];
    }
    const headers = new Headers(response.headers);
    headers.delete("set-cookie");
    return new Response(response.body, { status: response.status, headers });
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(getriebeApi, {
        baseUrl: origin,
        transformClient: HttpClient.mapRequest((request) =>
          csrfToken === undefined
            ? request
            : HttpClientRequest.setHeader(request, "x-csrf-token", csrfToken),
        ),
      });
      csrfToken = (yield* client.session.csrf()).body.csrfToken;
      const login = yield* client.session.login({
        payload: { username: "admin", password: "admin" },
      });
      assert.equal(login.headers["set-cookie"], undefined);
      assert.equal(
        (yield* client.session.profile()).body.user.username,
        "admin",
      );
      csrfToken = (yield* client.session.csrf()).body.csrfToken;
      const logout = yield* client.session.logout();
      assert.equal(logout.headers["set-cookie"], undefined);
      assert.equal(cookie, undefined);
      const denied = yield* Effect.exit(client.session.profile());
      const failure = Exit.findErrorOption(denied);
      assert.ok(Option.isSome(failure) && "status" in failure.value);
      assert.equal(failure.value.status, 401);
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, browserFetch),
    ),
  );
});
