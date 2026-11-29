import { createGetriebeClient, type TaskSummary } from "@getriebe/http-client";
import { Worklist } from "@getriebe/worklist";
import "@getriebe/worklist/functional.css";
import "@getriebe/worklist/theme.css";
import { type FormEvent, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

const client = createGetriebeClient();
function App() {
  const [signedIn, setSignedIn] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [opened, setOpened] = useState<TaskSummary>();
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
      {signedIn && (
        <>
          <div className="hosts">
            <article className="host host-a">
              <h2>Operations host</h2>
              <Worklist
                client={client}
                onOpenTask={setOpened}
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
                client={client}
                onOpenTask={setOpened}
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
              Host received task {opened.id} ({opened.bpmnElementId}).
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
