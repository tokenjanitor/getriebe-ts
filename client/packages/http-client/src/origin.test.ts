// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { createGetriebeClient } from "./index.js";

afterEach(() => {
  document.head.replaceChildren();
});
test("does not resolve the API through a cross-origin document base", async () => {
  const base = document.createElement("base");
  base.href = "https://other.example/";
  document.head.append(base);
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ items: [] }));
  await createGetriebeClient({ fetch: send }).worklist();
  assert.equal(
    send.mock.calls[0]?.[0],
    `${window.location.origin}/api/v1/worklist`,
  );
  assert.equal(send.mock.calls[0]?.[1]?.mode, "same-origin");
});
