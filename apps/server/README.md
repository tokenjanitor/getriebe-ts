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
- `GET /api/v1/session/csrf` returns the CSRF token for the current cookie
  or establishes an anonymous session and issues its cookie.
- `POST /api/v1/login` accepts a JSON object with `username` and `password`.
  It returns the current profile and establishes a session. Incorrect
  credentials return 401 with the same response for incorrect passwords and
  unknown accounts.
- `GET /api/v1/profile` returns the authenticated user's ID, username, display
  name, role keys and permissions.
- `POST /api/v1/logout` invalidates the current session and returns 204.

Use a cookie jar and request a token before login. Send the token in
`X-CSRF-Token` along with the current cookie on every write. Login rotates
the cookie and token. Fetch another token using the new cookie before
subsequent writes. Profile reads require only the cookie. The application uses
same-origin browser requests.

Authenticated sessions expire eight hours after login. A server restart
requires signing in again. The cookie is host-only, HTTP-only, SameSite=Strict
and Secure when configured for HTTPS termination.

`pnpm check` runs real HTTP tests for the authentication flow, session
revocation, readiness, and durable restart.

## User and role administration

The administrator can create, read, change, disable, and delete users under
`/api/v1/users`. Change your password at `POST /api/v1/profile/password`
using `currentPassword` and `newPassword`. Administrators can reset another
user's password at `POST /api/v1/users/{userId}/password`. Either password
change invalidates that user's sessions. Disabling a user also invalidates
their sessions.

Use `PUT /api/v1/users/{userId}/roles` with a complete `roles` list to update
role membership. The administrative `administrator` flag is independent of
the optional `permissions` list. That list configures the global
`model_manage` and `process_start` permissions. Neither grants a
task's required role implicitly.

Role keys are case-sensitive ASCII XML NCNames, up to 128 characters. They
do not change when a role is renamed. Roles referenced by users or retained
workflow history, and users referenced by process history, cannot be deleted.
At least one active administrator remains available. User and role lists
allow a 1–100 item page size, defaulting to 25. Follow the opaque
`nextCursor` on the same list endpoint.
