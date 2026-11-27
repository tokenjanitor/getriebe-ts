import { Button } from "@base-ui/react/button";
import { Field } from "@base-ui/react/field";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import {
  ApiError,
  instance,
  login,
  logout,
  type Problem,
  type ProblemPage,
  problems,
} from "./api.js";

type Screen = "loading" | "login" | "forbidden" | "ready" | "error";
type InstanceDetail = Awaited<ReturnType<typeof instance>>;

export function App() {
  const [screen, setScreen] = useState<Screen>("loading");
  const [page, setPage] = useState<ProblemPage>({ items: [] });
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<InstanceDetail>();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const refresh = useCallback(async () => {
    try {
      const result = await problems();
      setPage(result);
      setMessage("");
      setScreen("ready");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setScreen("login");
      else if (error instanceof ApiError && error.status === 403)
        setScreen("forbidden");
      else {
        setMessage(
          "The problem list could not be loaded. Check the connection and try again.",
        );
        setScreen((current) => (current === "ready" ? current : "error"));
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      await login(username, password);
      setPassword("");
      await refresh();
    } catch (error) {
      setMessage(
        error instanceof ApiError && error.status === 401
          ? "Sign in failed. Check your username and password and try again."
          : "Sign in could not be completed. Check the connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    try {
      await logout();
      setPage({ items: [] });
      setDetail(undefined);
      setUsername("");
      setMessage("");
      setScreen("login");
    } catch {
      setMessage(
        "Sign out could not be completed. Check the connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function more() {
    if (!page.nextCursor) return;
    setBusy(true);
    try {
      const next = await problems(page.nextCursor);
      setPage({ ...next, items: [...page.items, ...next.items] });
    } catch {
      setMessage("More problems could not be loaded. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function open(problem: Problem) {
    setBusy(true);
    setMessage("");
    try {
      setDetail(await instance(problem.instanceId));
    } catch {
      setMessage(
        "The process instance could not be opened. It may no longer be available.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <header className="masthead">
        <a className="brand" href="/">
          Getriebe <span>Backoffice</span>
        </a>
        <div className="header-actions">
          <span className="context">Administration</span>
          {(screen === "ready" || screen === "forbidden") && (
            <Button
              className="header-button"
              disabled={busy}
              onClick={() => void signOut()}
            >
              Sign out
            </Button>
          )}
        </div>
      </header>
      <div className="workspace">
        <nav aria-label="Administration">
          <span className="nav-current" aria-current="page">
            Process problems
          </span>
        </nav>
        <section className="content" aria-labelledby="heading">
          <div className="heading">
            <div>
              <p className="section-label">Operations</p>
              <h1 id="heading">Process problems</h1>
              <p className="lede">
                Find open problems and inspect the affected process.
              </p>
            </div>
            {screen === "ready" && (
              <Button
                className="button button-secondary"
                onClick={() => void refresh()}
              >
                Refresh
              </Button>
            )}
          </div>
          {message && (
            <p className="notice notice-error" role="alert">
              {message}
            </p>
          )}
          {screen === "loading" && <p role="status">Loading problems…</p>}
          {screen === "error" && (
            <Button className="button" onClick={() => void refresh()}>
              Try again
            </Button>
          )}
          {screen === "forbidden" && (
            <div className="empty">
              <h2>Administrator access required</h2>
              <p>Your account cannot view the administrative problem list.</p>
            </div>
          )}
          {screen === "login" && (
            <form
              className="login flow"
              onSubmit={(event) => void signIn(event)}
            >
              <h2>Sign in</h2>
              <p>Use an administrator account to view open problems.</p>
              <Field.Root className="field">
                <Field.Label>Username</Field.Label>
                <Field.Control
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  autoComplete="username"
                  required
                />
              </Field.Root>
              <Field.Root className="field">
                <Field.Label>Password</Field.Label>
                <Field.Control
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete="current-password"
                  required
                />
              </Field.Root>
              <Button className="button" type="submit" disabled={busy}>
                Sign in
              </Button>
            </form>
          )}
          {screen === "ready" && (
            <>
              <div className="list-header">
                <h2>Open problems</h2>
                <span>Updates every 30 seconds</span>
              </div>
              {page.items.length === 0 ? (
                <div className="empty">
                  <h3>No open problems</h3>
                  <p>There are no process problems that need attention.</p>
                </div>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Problem</th>
                        <th scope="col">Model</th>
                        <th scope="col">Activity</th>
                        <th scope="col">Last occurred</th>
                        <th scope="col">
                          <span className="sr-only">Process instance</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {page.items.map((item) => (
                        <tr key={item.id}>
                          <td>
                            <strong>{item.title}</strong>
                            <span className="identifier">
                              Instance {item.instanceId}
                            </span>
                          </td>
                          <td>{item.modelId}</td>
                          <td>{item.bpmnElementId ?? "Process"}</td>
                          <td>
                            {item.lastOccurredAt
                              ? new Date(item.lastOccurredAt).toLocaleString()
                              : "Not recorded"}
                          </td>
                          <td>
                            <Button
                              className="text-button"
                              aria-label={`View instance ${item.instanceId}`}
                              onClick={() => void open(item)}
                              disabled={busy}
                            >
                              View instance
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {page.nextCursor && (
                <Button
                  className="button button-secondary more"
                  disabled={busy}
                  onClick={() => void more()}
                >
                  Load more
                </Button>
              )}
              {detail && (
                <section
                  className="detail flow"
                  aria-labelledby="detail-heading"
                >
                  <div className="detail-heading">
                    <h2 id="detail-heading">Process instance</h2>
                    <Button
                      className="text-button"
                      onClick={() => setDetail(undefined)}
                    >
                      Close details
                    </Button>
                  </div>
                  <p className="identifier">{detail.id}</p>
                  <p>Status: {detail.status}</p>
                  <h3>Reported problems</h3>
                  {detail.issues.length === 0 ? (
                    <p>No open problems.</p>
                  ) : (
                    <p>{detail.issues.join("; ")}</p>
                  )}
                </section>
              )}
            </>
          )}
        </section>
      </div>
    </main>
  );
}
