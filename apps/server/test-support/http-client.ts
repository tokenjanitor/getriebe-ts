import assert from "node:assert/strict";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type HttpClient = (
  method: Method,
  path: string,
  payload?: object | string,
) => Promise<Response>;

export function request(origin: string, path: string, options?: RequestInit) {
  return fetch(`${origin}/api/v1${path}`, {
    signal: AbortSignal.timeout(5_000),
    ...options,
  });
}

export async function json<T>(response: Response, status = 200): Promise<T> {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return JSON.parse(body) as T;
}

export async function problem(
  response: Response,
  status: number,
  kind: string,
) {
  assert.equal(
    response.headers.get("Content-Type")?.split(";")[0],
    "application/problem+json",
  );
  const body = await json<{ status: number; type: string }>(response, status);
  assert.equal(body.status, status);
  assert.ok(body.type.endsWith(`/${kind}`), body.type);
}

export async function signIn(
  origin: string,
  username: string,
  password = username,
): Promise<HttpClient> {
  const response = await login(origin, username, password);
  assert.equal(response.status, 200, await response.text());
  const cookie = cookieFrom(response);
  const session = await csrf(origin, cookie);
  return (method, path, payload) => {
    const headers = new Headers(sessionHeaders(session));
    if (payload !== undefined) {
      headers.set(
        "Content-Type",
        typeof payload === "string" ? "application/xml" : "application/json",
      );
    }
    return request(origin, path, {
      method,
      headers,
      ...(payload === undefined
        ? {}
        : {
            body:
              typeof payload === "string" ? payload : JSON.stringify(payload),
          }),
    });
  };
}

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
  const response = await request(origin, "/session/csrf", { headers });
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

export async function login(
  origin: string,
  username: string,
  password: string,
  headers?: HeadersInit,
): Promise<Response> {
  const configured = new Headers(headers);
  const csrfSession = await csrf(origin, configured.get("Cookie") ?? undefined);
  for (const [name, value] of Object.entries(sessionHeaders(csrfSession))) {
    configured.set(name, value);
  }
  configured.set("Content-Type", "application/json");
  return request(origin, "/login", {
    method: "POST",
    headers: configured,
    body: JSON.stringify({ username, password }),
  });
}

export function cookieFrom(response: Response): string {
  const header = response.headers.get("Set-Cookie");
  assert.notEqual(header, null);
  assert.match(header ?? "", /; HttpOnly(?:;|$)/i);
  assert.match(header ?? "", /; SameSite=Strict(?:;|$)/i);
  const session = header?.split(";")[0];
  assert.ok(session);
  return session;
}
