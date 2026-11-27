import assert from "node:assert/strict";
import { openSqlite } from "@getriebe/persistence";
import type { FastifyInstance } from "fastify";
import { test } from "vitest";
import {
  retainRoleReference,
  retainUserReference,
} from "../src/auth/references.ts";
import { createServer } from "../src/index.ts";
import {
  type ClientSession,
  injectCsrf,
  sessionHeaders,
} from "../test-support/session-client.ts";

interface UserResponse {
  id: string;
  roles: string[];
  administrator: boolean;
}
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function login(app: FastifyInstance, username: string, password: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/login",
    headers: sessionHeaders(await injectCsrf(app)),
    payload: { username, password },
  });
  assert.equal(response.statusCode, 200, response.payload);
  const cookie = response.cookies.find(
    ({ name }) => name === "getriebe_session",
  );
  assert.ok(cookie);
  return injectCsrf(app, `${cookie.name}=${cookie.value}`);
}

function asUser(app: FastifyInstance, session: ClientSession) {
  return (method: Method, path: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: sessionHeaders(session),
      ...(payload === undefined ? {} : { payload }),
    });
}

test("administrators manage stable roles and users and protect historical references", async (t) => {
  const persistence = await openSqlite({ path: ":memory:" });
  const app = await createServer({ persistence });
  t.onTestFinished(async () => {
    await app.close();
    await persistence.close();
  });
  const admin = asUser(app, await login(app, "admin", "admin"));
  const guest = asUser(app, await login(app, "reviewer", "reviewer"));
  assert.equal((await guest("GET", "/users")).statusCode, 403);

  assert.equal(
    (await admin("POST", "/roles", { key: "invalid:key", name: "Invalid" }))
      .statusCode,
    400,
  );
  const role = await admin("POST", "/roles", {
    key: "quality-review",
    name: "Quality review",
  });
  assert.equal(role.statusCode, 201, role.payload);
  assert.equal(role.headers.location, "/api/v1/roles/quality-review");
  const created = await admin("POST", "/users", {
    username: "modeler",
    password: "local-password",
    roles: ["quality-review"],
    permissions: ["model_manage"],
  });
  assert.equal(created.statusCode, 201, created.payload);
  const { id } = created.json<UserResponse>();
  assert.ok(!("passwordHash" in created.json()));
  assert.equal(
    (await admin("DELETE", "/roles/quality-review")).statusCode,
    409,
  );
  const modeler = asUser(app, await login(app, "modeler", "local-password"));
  assert.equal((await modeler("GET", "/roles/quality-review")).statusCode, 200);
  assert.equal(
    (await modeler("PATCH", "/roles/quality-review", { name: "Renamed" }))
      .statusCode,
    403,
  );

  const changed = await admin("PUT", `/users/${id}/roles`, { roles: [] });
  assert.equal(changed.statusCode, 200);
  assert.deepEqual(changed.json<UserResponse>().roles, []);
  assert.equal(
    (await admin("PATCH", "/roles/quality-review", { name: "Renamed" }))
      .statusCode,
    200,
  );

  const page = await admin("GET", "/users?limit=1");
  const first = page.json<{ items: UserResponse[]; nextCursor: string }>();
  assert.equal(first.items.length, 1);
  assert.ok(first.nextCursor);
  assert.equal(
    (await admin("GET", `/roles?cursor=${first.nextCursor}`)).statusCode,
    400,
  );
  const next = (await admin("GET", `/users?cursor=${first.nextCursor}`)).json<{
    items: UserResponse[];
  }>();
  assert.equal(
    next.items.some((item) => item.id === first.items[0]?.id),
    false,
  );

  await persistence.transaction(async (tx) => {
    await retainUserReference(tx, id);
    await retainRoleReference(tx, "quality-review");
  });
  assert.equal((await admin("DELETE", `/users/${id}`)).statusCode, 409);
  assert.equal(
    (await admin("DELETE", "/roles/quality-review")).statusCode,
    409,
  );
  assert.equal(
    (await admin("PATCH", `/users/${id}`, { active: false })).statusCode,
    200,
  );
  assert.equal((await modeler("GET", "/profile")).statusCode, 401);
});

test("password changes and administrator resets invalidate existing sessions", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = asUser(app, await login(app, "admin", "admin"));
  const user = asUser(app, await login(app, "reviewer", "reviewer"));
  const secondSession = asUser(app, await login(app, "reviewer", "reviewer"));
  const {
    user: { id },
  } = (await user("GET", "/profile")).json<{ user: { id: string } }>();
  assert.equal(
    (
      await user("POST", "/profile/password", {
        currentPassword: "wrong",
        newPassword: "change",
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await user("POST", "/profile/password", {
        currentPassword: "reviewer",
        newPassword: "change",
      })
    ).statusCode,
    204,
  );
  assert.equal((await secondSession("GET", "/profile")).statusCode, 401);
  const changed = asUser(app, await login(app, "reviewer", "change"));
  assert.equal(
    (await admin("POST", `/users/${id}/password`, { newPassword: "reset" }))
      .statusCode,
    204,
  );
  assert.equal((await changed("GET", "/profile")).statusCode, 401);
  await login(app, "reviewer", "reset");
});

test("the last active administrator survives concurrent administrative changes", async (t) => {
  const app = await createServer({
    storage: { kind: "sqlite", path: ":memory:" },
  });
  t.onTestFinished(() => app.close());
  const admin = asUser(app, await login(app, "admin", "admin"));
  const {
    user: { id: adminId },
  } = (await admin("GET", "/profile")).json<{ user: { id: string } }>();
  const blocked = await admin("PATCH", `/users/${adminId}`, {
    administrator: false,
  });
  assert.equal(blocked.statusCode, 409);
  assert.match(blocked.json<{ type: string }>().type, /last-active-admin$/);
  const second = await admin("POST", "/users", {
    username: "second-admin",
    password: "local-password",
    administrator: true,
  });
  assert.equal(second.statusCode, 201, second.payload);
  const alternateId = second.json<UserResponse>().id;
  const [a, b] = await Promise.all([
    admin("PATCH", `/users/${adminId}`, { administrator: false }),
    admin("PATCH", `/users/${alternateId}`, { administrator: false }),
  ]);
  assert.equal([a, b].filter(({ statusCode }) => statusCode === 200).length, 1);
  assert.ok(
    [a, b].some(({ statusCode }) => statusCode === 409 || statusCode === 403),
  );
});
