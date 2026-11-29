# Getriebe HTTP client

This browser client targets the Getriebe HTTP server through the same origin as
its host application. The host owns sign-in and supplies the client to any
embedded component. Requests are anchored at the page origin and use same-origin fetch mode. The
browser stores the session cookie; do not copy it or
place credentials inside a worklist. Configure a same-origin absolute API path
when the API is routed somewhere other than `/api/v1`.

```ts
import { createGetriebeClient, GetriebeError } from "@getriebe/http-client";

const client = createGetriebeClient();
await client.login(username, password);
const page = await client.worklist({ limit: 25 });
try {
  await client.claim(page.items[0]!.id);
} catch (error) {
  if (error instanceof GetriebeError && error.kind === "conflict") {
    // Inform the user and reload the list; another actor may have acted.
  }
}
```

A write fetches a CSRF token for the current cookie immediately before the
request, including login and logout. Login rotates the session; no token is
cached across that change. The server remains authoritative about visibility
and permitted actions. `actions` describes the server's current view and can
become stale before a command. A 401 is `unauthenticated`, 403 is `forbidden`
(including CSRF rejection), 409 is `conflict`, and other HTTP errors are `http`.
`problemType`, when present, contains the server's problem type. Invalid JSON
or an invalid expected response raises `invalid-response`; network errors are
left as fetch errors. A host should handle an expired session and ask the user
to sign in again. The client does not retry commands automatically.

The current server uses host-only, HttpOnly, SameSite=Strict cookies and checks
Origin on writes. Route the UI and API through the same origin and follow the
server's trusted proxy and secure cookie configuration. This client makes no
cross-origin or server-side cookie-jar promise.
