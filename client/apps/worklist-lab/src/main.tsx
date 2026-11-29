import { createGetriebeClient, type TaskSummary } from "@getriebe/http-client";
import { Worklist } from "@getriebe/worklist";
import "@getriebe/worklist/functional.css";
import "@getriebe/worklist/theme.css";
import { type FormEvent, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

const client = createGetriebeClient();

function taskTitle(task: TaskSummary): string {
  if (task.bpmnElementId === "ApproveRequest")
    return "Approve purchase request";
  if (task.bpmnElementId === "FollowUp") return "Follow up with supplier";
  return task.bpmnElementId;
}

async function completeTask(
  id: string,
  fields: Readonly<Record<string, string>>,
) {
  const endpoint = `/api/v1/tasks/${encodeURIComponent(id)}`;
  const task = await fetch(endpoint);
  if (!task.ok) throw new Error("Could not read the task");
  const value: unknown = await task.json();
  const attempt = (value as { currentAttempt?: { id?: unknown } } | null)
    ?.currentAttempt?.id;
  if (typeof attempt !== "string")
    throw new Error("Claim the task before completing it");
  const session = await fetch("/api/v1/session/csrf");
  if (!session.ok) throw new Error("Could not read the current session");
  const profile: unknown = await session.json();
  const token = (profile as { csrfToken?: unknown } | null)?.csrfToken;
  if (typeof token !== "string")
    throw new Error("Could not read the current session");
  const result = await fetch(`${endpoint}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
    body: JSON.stringify({ attemptId: attempt, result: fields }),
  });
  if (!result.ok)
    throw new Error("Could not complete the task. Refresh the worklist.");
}
function App() {
  const [signedIn, setSignedIn] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [opened, setOpened] = useState<TaskSummary>();
  const [completed, setCompleted] = useState("");
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);

  async function complete(
    task: TaskSummary,
    fields: Readonly<Record<string, string>>,
    notice: string,
  ) {
    setMessage("");
    setCompleted("");
    setSaving(true);
    try {
      await completeTask(task.id, fields);
      setOpened(undefined);
      setCompleted(`${notice} for instance ${task.instanceId}.`);
      setRevision((previous) => previous + 1);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Could not complete the task.",
      );
    } finally {
      setSaving(false);
    }
  }
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      await client.login(username, password);
      setPassword("");
      setMessage("");
      setSignedIn(true);
    } catch {
      setMessage("Sign in failed.");
    }
  }
  return (
    <main>
      <h1>Worklist embedding lab</h1>
      <p>
        Two hosts use the same signed-in client. Opening a task passes it to
        this host.
      </p>
      {!signedIn && (
        <form onSubmit={(event) => void login(event)}>
          <label>
            Username{" "}
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
          <label>
            Password{" "}
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <button type="submit">Sign in</button>
        </form>
      )}
      {message && <p role="alert">{message}</p>}
      {completed && <p role="status">{completed}</p>}
      {signedIn && (
        <>
          <div className="hosts">
            <article className="host host-a">
              <h2>Operations host</h2>
              <Worklist
                key={revision}
                client={client}
                onOpenTask={setOpened}
                taskTitle={taskTitle}
                onSessionExpired={() => {
                  setSignedIn(false);
                  setMessage("Session ended.");
                }}
                refreshIntervalMs={0}
              />
            </article>
            <article className="host host-b">
              <h2>Portal host</h2>
              <Worklist
                key={revision}
                client={client}
                onOpenTask={setOpened}
                taskTitle={taskTitle}
                onSessionExpired={() => {
                  setSignedIn(false);
                  setMessage("Session ended.");
                }}
                refreshIntervalMs={0}
              />
            </article>
          </div>
          {opened && (
            <aside aria-label="Host task details">
              <p>
                Host received task {opened.id} ({opened.bpmnElementId}).
              </p>
              {opened.bpmnElementId === "checkDocuments" &&
                opened.actions.includes("complete") && (
                  <button
                    disabled={saving}
                    onClick={() =>
                      void complete(opened, {}, "Document check completed")
                    }
                    type="button"
                  >
                    Complete document check
                  </button>
                )}
              {opened.bpmnElementId === "ApproveRequest" &&
                opened.actions.includes("complete") && (
                  <form
                    key={opened.id}
                    onSubmit={(event) => {
                      event.preventDefault();
                      const values = new FormData(event.currentTarget);
                      const purchaseOrderId = values.get("purchaseOrderId");
                      const supplierId = values.get("supplierId");
                      if (
                        typeof purchaseOrderId !== "string" ||
                        !purchaseOrderId.trim() ||
                        typeof supplierId !== "string" ||
                        !supplierId.trim()
                      ) {
                        setMessage(
                          "Enter the purchase order ID and supplier ID.",
                        );
                        return;
                      }
                      void complete(
                        opened,
                        { purchaseOrderId, supplierId },
                        "Purchase request approved",
                      );
                    }}
                  >
                    <label>
                      Purchase order ID{" "}
                      <input name="purchaseOrderId" required />
                    </label>
                    <label>
                      Supplier ID{" "}
                      <input
                        name="supplierId"
                        defaultValue="SUPPLIER-1"
                        required
                      />
                    </label>
                    <button type="submit" disabled={saving}>
                      Approve purchase request
                    </button>
                  </form>
                )}
            </aside>
          )}
        </>
      )}
    </main>
  );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing root");
createRoot(root).render(<App />);
