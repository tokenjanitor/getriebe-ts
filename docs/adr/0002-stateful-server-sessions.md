# Stateful server sessions

The HTTP server uses Fastify with its Cookie and Session plugins. The cookie
carries a signed session identifier. The server holds the session in memory
and regenerates its identifier after successful login. Users sign in again
after a server restart.

An authenticated session identifies a user and the version of their
credentials. A protected operation loads the current account in the same
storage transaction that performs the operation. This makes current role
assignments authoritative and lets account management revoke sessions by
changing the credential version. The session itself does not store roles or
permissions.

Passwords use Node's scrypt with a random per-account salt. Authentication
runs the costly password derivation outside storage transactions, then checks
that the account and credential version are still current before creating the
session. The bootstrap hashes its account passwords before atomically saving
the new installation's accounts, roles and initialization marker.

The Fastify CSRF Protection plugin binds a write token to the server-side
session. A client obtains a token before signing in and fetches a fresh version
after login rotates the session. Writes require the token in a header. The
server also rejects a mismatched Origin when an Origin header is present.
Login accepts JSON and is rate-limited. An absolute deadline stored with
the session actor makes the eight-hour limit independent of token refreshes.
