import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

export interface ClientSession {
  readonly cookie: string;
  readonly csrfToken: string;
}

export function sessionHeaders(session: ClientSession): Record<string, string> {
  return { Cookie: session.cookie, "X-CSRF-Token": session.csrfToken };
}

export async function csrf(
  origin: string,
  cookie?: string,
): Promise<ClientSession> {
  const headers = new Headers();
  if (cookie !== undefined) {
    headers.set("Cookie", cookie);
  }
  const response = await fetch(`${origin}/api/v1/session/csrf`, {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body: unknown = await response.json();
  assert.ok(typeof body === "object" && body !== null && "csrfToken" in body);
  assert.equal(typeof body.csrfToken, "string");
  const currentCookie =
    response.headers.get("Set-Cookie")?.split(";")[0] ?? cookie;
  assert.ok(currentCookie);
  assert.ok(typeof body.csrfToken === "string" && body.csrfToken.length > 0);
  return { cookie: currentCookie, csrfToken: body.csrfToken };
}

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
