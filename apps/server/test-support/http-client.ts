import assert from "node:assert/strict";
import { csrf, sessionHeaders } from "./session-client.ts";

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
  const initial = await csrf(origin);
  const response = await request(origin, "/login", {
    method: "POST",
    headers: { ...sessionHeaders(initial), "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200, await response.text());
  const cookie = response.headers.get("Set-Cookie")?.split(";")[0];
  assert.ok(cookie);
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
