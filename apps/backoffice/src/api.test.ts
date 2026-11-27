import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { ApiError, login, logout, problems } from "./api.js";

afterEach(() => vi.unstubAllGlobals());

test("login obtains a CSRF token and submits it with the credentials", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ csrfToken: "token" }), { status: 200 }),
    )
    .mockResolvedValueOnce(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  await login("admin", "example");
  assert.equal(fetch.mock.calls[0]?.[0], "/api/v1/session/csrf");
  assert.equal(fetch.mock.calls[1]?.[0], "/api/v1/login");
  assert.equal(fetch.mock.calls[1]?.[1]?.headers["X-CSRF-Token"], "token");
  assert.equal(fetch.mock.calls[1]?.[1]?.credentials, "same-origin");
});

test("logout handles the empty server response and sends the CSRF token", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ csrfToken: "token" }), { status: 200 }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  await logout();
  assert.equal(fetch.mock.calls[1]?.[0], "/api/v1/logout");
  assert.equal(fetch.mock.calls[1]?.[1]?.headers["X-CSRF-Token"], "token");
});

test("problem pages encode cursors and reject malformed or unauthorized responses", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "p",
              modelId: "m",
              instanceId: "i",
              versionId: "v",
              title: "Needs attention",
            },
          ],
          nextCursor: "next",
        }),
        { status: 200 },
      ),
    )
    .mockResolvedValueOnce(new Response("{}", { status: 200 }))
    .mockResolvedValueOnce(new Response("{}", { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const page = await problems("a/b");
  assert.equal(fetch.mock.calls[0]?.[0], "/api/v1/admin/problems?cursor=a%2Fb");
  assert.equal(page.items[0]?.id, "p");
  await assert.rejects(problems(), /Invalid problems page/);
  await assert.rejects(
    problems(),
    (error: unknown) => error instanceof ApiError && error.status === 403,
  );
});
