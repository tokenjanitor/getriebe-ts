// @vitest-environment jsdom
import assert from "node:assert/strict";
import {
  type GetriebeClient,
  GetriebeError,
  type TaskSummary,
} from "@getriebe/http-client";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, test, vi } from "vitest";
import { Worklist } from "./index.js";

const available: TaskSummary = {
  id: "one",
  instanceId: "i1",
  modelId: "orders",
  versionId: "v1",
  bpmnElementId: "Review",
  state: "open",
  createdAt: "2026-01-01",
  actions: ["claim"],
};
const assigned: TaskSummary = {
  ...available,
  id: "two",
  bpmnElementId: "Approval",
  assignee: { id: "u" },
  actions: ["release"],
};
function client(): GetriebeClient {
  return {
    login: vi.fn(),
    logout: vi.fn(),
    worklist: vi.fn().mockResolvedValue({ items: [] }),
    claim: vi.fn().mockResolvedValue(assigned),
    release: vi.fn().mockResolvedValue(available),
  };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("loads more, filters loaded tasks and hands an opened task to the host", async () => {
  const api = client();
  vi.mocked(api.worklist)
    .mockResolvedValueOnce({ items: [available], nextCursor: "next" })
    .mockResolvedValueOnce({ items: [assigned] });
  const opened = vi.fn();
  render(
    <Worklist
      client={api}
      onOpenTask={opened}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  await screen.findByText("Review");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByText("Approval");
  fireEvent.change(screen.getByRole("combobox", { name: "Show tasks" }), {
    target: { value: "assigned" },
  });
  assert.equal(screen.queryByText("Review"), null);
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  assert.equal(opened.mock.calls[0]?.[0], assigned);
  assert.deepEqual(vi.mocked(api.worklist).mock.calls[1]?.[0], {
    limit: 25,
    cursor: "next",
  });
});

test("reports a competing action and refreshes the server state", async () => {
  const api = client();
  vi.mocked(api.worklist)
    .mockResolvedValueOnce({ items: [available] })
    .mockResolvedValueOnce({ items: [assigned] });
  vi.mocked(api.claim).mockRejectedValueOnce(
    new GetriebeError("conflict", "conflict", 409),
  );
  render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  const claim = await screen.findByRole("button", { name: "Claim" });
  claim.focus();
  fireEvent.click(claim);
  assert.ok(await screen.findByRole("alert"));
  await screen.findByText("Approval");
  assert.ok(screen.getByRole("button", { name: "Release" }));
  await waitFor(() =>
    assert.equal(
      document.activeElement ===
        screen.getByRole("button", { name: "Refresh" }),
      true,
    ),
  );
});

test("distinguishes members of the same parallel review", async () => {
  const api = client();
  const reviews: TaskSummary[] = [
    {
      ...available,
      multiInstance: { roundId: "round", index: 0, item: "budget" },
    },
    {
      ...available,
      id: "two",
      multiInstance: { roundId: "round", index: 1, item: "einkauf" },
    },
  ];
  vi.mocked(api.worklist).mockResolvedValue({ items: reviews });
  render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  assert.ok(await screen.findByRole("heading", { name: "Review · budget" }));
  assert.ok(await screen.findByRole("heading", { name: "Review · einkauf" }));
});

test("shows a local deadline and clears actions after a timer wins", async () => {
  const api = client();
  const dueAt = "2026-01-01T13:05:42.123Z";
  vi.mocked(api.worklist)
    .mockResolvedValueOnce({ items: [{ ...available, dueAt }] })
    .mockResolvedValueOnce({
      items: [{ ...available, dueAt, state: "withdrawn" }],
    });
  vi.mocked(api.claim).mockRejectedValueOnce(
    new GetriebeError(
      "conflict",
      "withdrawn",
      409,
      "https://tokenjanitor.github.io/getriebe/problems/task-withdrawn",
    ),
  );
  const { container } = render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  const claim = await screen.findByRole("button", { name: "Claim" });
  const time = container.querySelector("time");
  assert.equal(time?.dateTime, dueAt);
  assert.ok(time?.textContent);
  assert.notEqual(time.textContent, dueAt);
  fireEvent.click(claim);
  await screen.findByText("The task was withdrawn at its deadline.");
  assert.equal(screen.queryByRole("button", { name: "Claim" }), null);
  assert.equal(screen.queryByRole("button", { name: "Open" }), null);
});

test("notifies the host once when the session expires", async () => {
  const api = client();
  vi.mocked(api.worklist).mockRejectedValue(
    new GetriebeError("unauthenticated", "expired", 401),
  );
  const expired = vi.fn();
  render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={expired}
      refreshIntervalMs={0}
    />,
  );
  await screen.findByText("Your session has ended. Sign in again.");
  await waitFor(() => assert.equal(expired.mock.calls.length, 1));
  assert.equal(
    screen.getByRole("button", { name: "Refresh" }).hasAttribute("disabled"),
    true,
  );
});

test("shows loading failure and can recover on retry", async () => {
  const api = client();
  vi.mocked(api.worklist)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ items: [] });
  render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  assert.ok(
    await screen.findByText("No tasks in the loaded pages match this filter."),
  );
});

test("refreshes periodically and stops after unmount", async () => {
  const api = client();
  const { unmount } = render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={20}
    />,
  );
  await waitFor(() =>
    assert.ok(vi.mocked(api.worklist).mock.calls.length >= 2),
  );
  unmount();
  const count = vi.mocked(api.worklist).mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(vi.mocked(api.worklist).mock.calls.length, count);
});

test("keeps an action error visible after refreshing", async () => {
  const api = client();
  vi.mocked(api.worklist).mockResolvedValue({ items: [available] });
  vi.mocked(api.claim).mockRejectedValueOnce(
    new GetriebeError("forbidden", "denied", 403),
  );
  render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Claim" }));
  await waitFor(() =>
    assert.equal(vi.mocked(api.worklist).mock.calls.length, 2),
  );
  assert.ok(
    await screen.findByText(
      "The action could not be completed. Refresh and try again.",
    ),
  );
});

test("keeps a conflicting action disabled and reports the conflict when refresh fails", async () => {
  const api = client();
  vi.mocked(api.worklist)
    .mockResolvedValueOnce({ items: [available] })
    .mockRejectedValueOnce(new Error("offline"));
  vi.mocked(api.claim).mockRejectedValueOnce(
    new GetriebeError("conflict", "conflict", 409),
  );
  render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Claim" }));
  await waitFor(() =>
    assert.equal(vi.mocked(api.worklist).mock.calls.length, 2),
  );
  assert.match(
    (await screen.findByRole("alert")).textContent ?? "",
    /changed/i,
  );
  assert.equal(
    screen.getByRole("button", { name: "Claim" }).hasAttribute("disabled"),
    true,
  );
});

test("changing the polling interval does not restart an expired session", async () => {
  const api = client();
  vi.mocked(api.worklist).mockRejectedValue(
    new GetriebeError("unauthenticated", "expired", 401),
  );
  const expired = vi.fn();
  const props = { client: api, onOpenTask: vi.fn(), onSessionExpired: expired };
  const { rerender } = render(<Worklist {...props} refreshIntervalMs={0} />);
  await screen.findByText("Your session has ended. Sign in again.");
  rerender(<Worklist {...props} refreshIntervalMs={20} />);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(vi.mocked(api.worklist).mock.calls.length, 1);
  assert.equal(expired.mock.calls.length, 1);
});

test("a later poll does not steal focus after the action refresh fails", async () => {
  const api = client();
  vi.mocked(api.worklist)
    .mockResolvedValueOnce({ items: [available] })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ items: [available] });
  const { container } = render(
    <>
      <button type="button">Host control</button>
      <Worklist
        client={api}
        onOpenTask={vi.fn()}
        onSessionExpired={vi.fn()}
        refreshIntervalMs={80}
      />
    </>,
  );
  const claim = await screen.findByRole("button", { name: "Claim" });
  claim.focus();
  fireEvent.click(claim);
  await waitFor(() =>
    assert.equal(vi.mocked(api.worklist).mock.calls.length >= 2, true),
  );
  const host = screen.getByRole("button", { name: "Host control" });
  host.focus();
  await waitFor(() =>
    assert.ok(vi.mocked(api.worklist).mock.calls.length >= 3),
  );
  assert.equal(document.activeElement === host, true);
  assert.ok(container);
});

test("a successful refresh unlocks an action after a conflict", async () => {
  const api = client();
  vi.mocked(api.worklist)
    .mockResolvedValueOnce({ items: [available] })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ items: [available] });
  vi.mocked(api.claim).mockRejectedValueOnce(
    new GetriebeError("conflict", "conflict", 409),
  );
  render(
    <Worklist
      client={api}
      onOpenTask={vi.fn()}
      onSessionExpired={vi.fn()}
      refreshIntervalMs={0}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Claim" }));
  await screen.findByText("The task changed. Refresh failed. Try again.");
  assert.equal(
    (screen.getByRole("button", { name: "Claim" }) as HTMLButtonElement)
      .disabled,
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByText("The task changed. The list has been refreshed.");
  assert.equal(
    (screen.getByRole("button", { name: "Claim" }) as HTMLButtonElement)
      .disabled,
    false,
  );
});
