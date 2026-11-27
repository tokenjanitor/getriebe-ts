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

The baseline local browser policy uses a SameSite cookie and rejects a
mismatched Origin on a state-changing request when an Origin header is
present. Login accepts JSON only and is rate-limited. The browser integration
contract is finalized with the UI.
