import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

import {
  type ClientSession,
  sessionHeaders,
} from "../../server-test/support/http-client.ts";

export {
  type ClientSession,
  sessionHeaders,
} from "../../server-test/support/http-client.ts";

export async function injectCsrf(
  app: FastifyInstance,
  cookie?: string,
): Promise<ClientSession> {
  const response = await app.inject({
    url: "/api/v1/session/csrf",
    ...(cookie === undefined ? {} : { headers: { Cookie: cookie } }),
  });
  assert.equal(response.statusCode, 200);
  const { csrfToken } = response.json<{ csrfToken: string }>();
  const issuedCookie = response.cookies.find(
    ({ name }) => name === "getriebe_session",
  );
  const currentCookie =
    issuedCookie === undefined
      ? cookie
      : `${issuedCookie.name}=${issuedCookie.value}`;
  assert.ok(currentCookie);
  assert.ok(csrfToken);
  return { cookie: currentCookie, csrfToken };
}

export async function loginSession(
  app: FastifyInstance,
  username: string,
  password = username,
): Promise<ClientSession> {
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
