# Getriebe server

Build and run the local server from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/server/dist/cli.js
```

The defaults are `http://127.0.0.1:3000` and SQLite at `./getriebe.sqlite`
relative to the process working directory. The server creates the SQLite parent
directory, opens the chosen store, checks its schema, and bootstraps identity
before listening. A startup error stops the process with a diagnostic.

A new demo installation creates three accounts. Each password equals its
username.

| Username    | Role or permissions                                |
| ----------- | -------------------------------------------------- |
| `admin`     | Administration, model management and process start |
| `requester` | Requester role and process start                   |
| `reviewer`  | Reviewer role                                      |

Demo startup serves only loopback. Disable it for other installations. A new
non-demo installation requires an explicit initial administrator password.
Existing users, credentials and roles survive restart. Switching demo settings
does not rewrite an existing database. Use a separate SQLite file or PostgreSQL
database for a separate installation.

| Environment variable                | Meaning                                                                                                          |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GETRIEBE_DEMO`                     | `true` by default. Set `false` to initialize without the demo accounts.                                          |
| `GETRIEBE_ADMIN_USERNAME`           | Initial non-demo admin name. Defaults to `admin`.                                                                |
| `GETRIEBE_ADMIN_PASSWORD`           | Initial non-demo admin password. Required for the first non-demo start.                                          |
| `GETRIEBE_HOST` and `GETRIEBE_PORT` | Listener. Defaults to `127.0.0.1:3000`.                                                                          |
| `GETRIEBE_STORAGE`                  | `sqlite` or `postgres`. Defaults to `sqlite`.                                                                    |
| `GETRIEBE_SQLITE_PATH`              | SQLite file path for this installation.                                                                          |
| `GETRIEBE_POSTGRES_URL`             | PostgreSQL connection URL. Defaults to the local Compose database when PostgreSQL is selected.                   |
| `GETRIEBE_SECURE_COOKIES`           | Set `true` when a loopback reverse proxy terminates HTTPS. The proxy must supply the external host and protocol. |

Use `docker compose up -d --wait postgres` and `GETRIEBE_STORAGE=postgres`
to select the bundled local PostgreSQL container. See the
[persistence contract](../../packages/persistence/README.md) for the database
assumptions and local contract tests.

## Verify over HTTP

- `GET /api/v1/health/ready` returns `{"ready":true}` once ready, or
  `{"ready":false}` and 503 if the storage check fails while running.
- `POST /api/v1/login` accepts a JSON object with `username` and `password`.
  It returns the current profile and establishes a session. Incorrect
  credentials return 401 with the same response for incorrect passwords and
  unknown accounts.
- `GET /api/v1/profile` returns the authenticated user's ID, username, display
  name, role keys and permissions.
- `POST /api/v1/logout` invalidates the current session and returns 204.

Local HTTP clients should retain the cookie from login and send it on later
requests. Sessions are held in server memory and expire after eight hours.
A server restart requires another login. The cookie is HTTP-only and
SameSite=Strict. Requests that supply an Origin for a write must match the
server origin. The browser integration contract will document any additional
requirements as the UI is implemented.

`pnpm check` runs real HTTP tests for the authentication flow, session
revocation, readiness, and durable restart.
