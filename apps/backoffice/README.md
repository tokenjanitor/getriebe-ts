# Backoffice

The initial backoffice contains the administrator's open process problem list
and a read-only instance detail. Sign in with a Getriebe administrator account.
The UI refreshes the first page automatically and provides manual refresh and
pagination. It does not mark problems as resolved or repeat service tasks.

Start the Getriebe server locally, then run `pnpm --filter @getriebe/backoffice dev`.
The Vite development server listens on loopback and proxies `/api` to
`http://127.0.0.1:3000`; set `GETRIEBE_API_ORIGIN` to use another local server.
The development proxy forwards a browser origin only after matching its own
origin; other origins remain subject to the server's checks.

`pnpm --filter @getriebe/backoffice build` creates static assets under `dist`.
For a deployed build, the host must serve those assets and route `/api` to the
Getriebe server under the same origin, with the server's documented session,
cookie, CSRF and trusted proxy requirements. The Vite proxy is for development
only. No live refresh channel or full backoffice navigation is implied.

The app uses React and Base UI. Its native CSS is organized into layers and
compositions; it styles this whole application, not a reusable embedded widget.
The server remains responsible for authorization and filtering diagnostics.
