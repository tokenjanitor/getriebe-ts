import { Button } from "@base-ui/react/button";
import {
  type GetriebeClient,
  GetriebeError,
  type TaskPage,
  type TaskSummary,
} from "@getriebe/http-client";
import { useCallback, useEffect, useRef, useState } from "react";

export interface WorklistProps {
  readonly client: GetriebeClient;
  readonly taskTitle?: (task: TaskSummary) => string;
  readonly onOpenTask: (task: TaskSummary) => void;
  readonly onSessionExpired: () => void;
  readonly refreshIntervalMs?: number;
  readonly pageSize?: number;
}

type Filter = "all" | "available" | "assigned";
type View = "loading" | "ready" | "error" | "expired";

const localDeadline = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

export function Worklist({
  client,
  onOpenTask,
  taskTitle,
  onSessionExpired,
  refreshIntervalMs = 30_000,
  pageSize = 25,
}: WorklistProps) {
  const [view, setView] = useState<View>("loading");
  const [page, setPage] = useState<TaskPage>({ items: [] });
  const [filter, setFilter] = useState<Filter>("all");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const epoch = useRef(0);
  const expired = useRef(false);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const openButtons = useRef(new Map<string, HTMLElement>());
  const pendingFocus = useRef<{ taskId: string; origin: Element } | null>(null);
  const conflictNotice = useRef(false);
  const [staleActions, setStaleActions] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const sessionCallback = useRef(onSessionExpired);
  sessionCallback.current = onSessionExpired;

  const report = useCallback((error: unknown, fallback: string) => {
    if (error instanceof GetriebeError && error.kind === "unauthenticated") {
      if (!expired.current) {
        expired.current = true;
        setView("expired");
        sessionCallback.current();
      }
      return;
    }
    setMessage(fallback);
  }, []);

  const refresh = useCallback(
    async (notice = "") => {
      if (active.current || expired.current) return;
      active.current = true;
      setBusy(true);
      const current = epoch.current;
      try {
        const result = await client.worklist({ limit: pageSize });
        if (epoch.current !== current) return;
        setPage(result);
        setView("ready");
        setStaleActions(new Set());
        setMessage(
          notice ||
            (conflictNotice.current
              ? "The task changed. The list has been refreshed."
              : ""),
        );
        conflictNotice.current = false;
      } catch (error) {
        if (epoch.current !== current) return;
        pendingFocus.current = null;
        report(
          error,
          conflictNotice.current
            ? "The task changed. Refresh failed. Try again."
            : "The worklist could not be loaded. Try again.",
        );
        setView((previous) => (previous === "loading" ? "error" : previous));
      } finally {
        if (epoch.current === current) {
          active.current = false;
          setBusy(false);
        }
      }
    },
    [client, pageSize, report],
  );

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new client defines a new session.
  useEffect(() => {
    epoch.current += 1;
    active.current = false;
    expired.current = false;
    conflictNotice.current = false;
    pendingFocus.current = null;
    setStaleActions(new Set());
    setView("loading");
    setPage({ items: [] });
    setMessage("");
    void refreshRef.current();
    return () => {
      epoch.current += 1;
      pendingFocus.current = null;
    };
  }, [client]);

  useEffect(() => {
    if (refreshIntervalMs <= 0) return;
    const timer = window.setInterval(() => void refresh(), refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [refresh, refreshIntervalMs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focus follows the rendered page after an action.
  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending !== null && view === "ready") {
      if (
        document.activeElement === pending.origin ||
        document.activeElement === document.body
      ) {
        (
          openButtons.current.get(pending.taskId) ?? refreshButton.current
        )?.focus();
      }
      pendingFocus.current = null;
    }
  }, [page, view]);

  async function more() {
    if (!page.nextCursor || active.current || expired.current) return;
    active.current = true;
    setBusy(true);
    const current = epoch.current;
    try {
      const next = await client.worklist({
        limit: pageSize,
        cursor: page.nextCursor,
      });
      if (current !== epoch.current) return;
      setPage((previous) => ({
        ...next,
        items: [
          ...previous.items,
          ...next.items.filter(
            (item) => !previous.items.some((old) => old.id === item.id),
          ),
        ],
      }));
      if (!conflictNotice.current) setMessage("");
    } catch (error) {
      if (current === epoch.current)
        report(
          error,
          conflictNotice.current
            ? "The task changed. Refresh failed. Try again."
            : "More tasks could not be loaded. Try again.",
        );
    } finally {
      if (current === epoch.current) {
        active.current = false;
        setBusy(false);
      }
    }
  }

  async function act(
    item: TaskSummary,
    action: "claim" | "release",
    trigger: HTMLElement,
  ) {
    if (active.current || expired.current || staleActions.has(item.id)) return;
    const restoreFocus = document.activeElement === trigger;
    active.current = true;
    setBusy(true);
    const current = epoch.current;
    let notice = "";
    try {
      await client[action](item.id);
    } catch (error) {
      if (current !== epoch.current) return;
      if (error instanceof GetriebeError && error.kind === "conflict") {
        const withdrawn =
          error.problemType?.endsWith("/task-withdrawn") === true;
        conflictNotice.current = true;
        setStaleActions((previous) => new Set([...previous, item.id]));
        setMessage(
          withdrawn
            ? "The task was withdrawn. Refreshing the list."
            : "The task changed. Refreshing the list.",
        );
        notice = withdrawn
          ? "The task was withdrawn at its deadline."
          : "The task changed. The list has been refreshed.";
      } else {
        notice = "The action could not be completed. Refresh and try again.";
        report(error, notice);
      }
    } finally {
      if (current === epoch.current) {
        active.current = false;
        setBusy(false);
      }
    }
    if (current === epoch.current && !expired.current) {
      pendingFocus.current = restoreFocus
        ? { taskId: item.id, origin: trigger }
        : null;
      await refresh(notice);
    }
  }

  const items = page.items.filter(
    (item) =>
      item.state !== "withdrawn" &&
      (filter === "all" ||
        (filter === "available"
          ? item.actions.includes("claim")
          : item.assignee !== undefined)),
  );
  return (
    <section className="gt-worklist" aria-label="Worklist">
      <div className="gt-worklist__header">
        <h2>Worklist</h2>
        <Button
          className="gt-worklist__button"
          ref={refreshButton}
          disabled={busy || view === "expired"}
          onClick={() => void refresh()}
        >
          Refresh
        </Button>
      </div>
      <div className="gt-worklist__filter">
        <label>
          Show{" "}
          <select
            aria-label="Show tasks"
            value={filter}
            onChange={(event) => setFilter(event.target.value as Filter)}
          >
            <option value="all">All loaded tasks</option>
            <option value="available">Available</option>
            <option value="assigned">Assigned</option>
          </select>
        </label>
      </div>
      {message && (
        <p className="gt-worklist__notice" role="alert">
          {message}
        </p>
      )}
      {view === "loading" && <p role="status">Loading tasks…</p>}
      {view === "error" && (
        <Button
          className="gt-worklist__button"
          disabled={busy}
          onClick={() => void refresh()}
        >
          Try again
        </Button>
      )}
      {view === "expired" && (
        <p role="status">Your session has ended. Sign in again.</p>
      )}
      {view === "ready" && (
        <>
          {items.length === 0 ? (
            <p role="status">No tasks in the loaded pages match this filter.</p>
          ) : (
            <ul className="gt-worklist__items">
              {items.map((item) => (
                <li className="gt-worklist__item" key={item.id}>
                  <div>
                    <h3>
                      {taskTitle?.(item) ?? item.bpmnElementId}
                      {item.multiInstance === undefined
                        ? ""
                        : ` · ${item.multiInstance.item}`}
                    </h3>
                    <p>
                      Process {item.modelId} · Instance {item.instanceId}
                    </p>
                    {item.scopePath !== undefined && (
                      <p>
                        Sub-Process{" "}
                        {item.scopePath
                          .map(({ bpmnElementId }) => bpmnElementId)
                          .join(" › ")}
                      </p>
                    )}
                    <p>{item.assignee ? "Assigned" : "Available"}</p>
                    {item.dueAt !== undefined && (
                      <p>
                        Due{" "}
                        <time dateTime={item.dueAt}>
                          {localDeadline.format(new Date(item.dueAt))}
                        </time>
                      </p>
                    )}
                  </div>
                  <div className="gt-worklist__actions">
                    <Button
                      className="gt-worklist__button"
                      ref={(element) => {
                        if (element) openButtons.current.set(item.id, element);
                        else openButtons.current.delete(item.id);
                      }}
                      onClick={() => onOpenTask(item)}
                    >
                      Open
                    </Button>
                    {item.actions.includes("claim") && (
                      <Button
                        className="gt-worklist__button"
                        disabled={busy || staleActions.has(item.id)}
                        onClick={(event) =>
                          void act(item, "claim", event.currentTarget)
                        }
                      >
                        Claim
                      </Button>
                    )}
                    {item.actions.includes("release") && (
                      <Button
                        className="gt-worklist__button"
                        disabled={busy || staleActions.has(item.id)}
                        onClick={(event) =>
                          void act(item, "release", event.currentTarget)
                        }
                      >
                        Release
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {page.nextCursor && (
            <Button
              className="gt-worklist__button"
              disabled={busy}
              onClick={() => void more()}
            >
              Load more
            </Button>
          )}
        </>
      )}
    </section>
  );
}
