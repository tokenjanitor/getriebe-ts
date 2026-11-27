// @vitest-environment jsdom
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, test, vi } from "vitest";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("an administrator can inspect a listed process instance", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "problem-1",
              modelId: "order",
              versionId: "v1",
              instanceId: "instance-1",
              title: "Assignment failed",
              bpmnElementId: "review",
            },
          ],
        }),
      ),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "instance-1",
          status: "running",
          issues: [{ title: "Assignment failed" }],
        }),
      ),
    );
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  assert.ok(await screen.findByText("Assignment failed"));
  fireEvent.click(
    screen.getByRole("button", { name: /view instance instance-1/i }),
  );
  assert.ok(await screen.findByText("Status: running"));
  assert.equal(fetch.mock.calls[1]?.[0], "/api/v1/instances/instance-1");
});

test("a non-administrator can sign out and switch accounts", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response("{}", { status: 403 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: "token" })))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  assert.ok(await screen.findByText("Administrator access required"));
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  assert.ok(await screen.findByRole("button", { name: "Sign in" }));
  assert.equal(fetch.mock.calls[2]?.[0], "/api/v1/logout");
});
