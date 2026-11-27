# Server black-box tests

Run from the workspace root.

```sh
pnpm test:contract
```

The suite starts the built server as a separate process.
Tests send real HTTP requests, configure storage through the CLI environment
and observe CLI output and exit status. They use no in-process server hooks,
storage records or mocked clocks.

| File                                             | Coverage                                                                                                                          |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| [HTTP sessions](http.test.ts)                    | Readiness, login, cookie rotation, logout, origin, CSRF and Secure host-only cookies behind a loopback proxy                      |
| [Browser contract](browser-contract.test.ts)     | Password changes and resets invalidate sessions, invalid body and media type, request size and login rate limits                  |
| [Worklist and models](worklist-contract.test.ts) | Competing claims, claim versus role removal, concurrent deployments, exact version selection and current versus historical access |
| [Demo workflows](demo.test.ts)                   | Order approval, revision and withdrawal, continuation after SIGTERM, and a parallel human task and service task                   |
| [Runtime](runtime-contract.test.ts)              | Administrator bootstrap, persistent and in-memory storage, startup diagnostics and a real workflow problem in the admin overview  |

By default the suite launches the Effect server at `apps/server/dist/cli.js`. To compare another
implementation, build it separately and set `GETRIEBE_TEST_SERVER_ENTRY` to the
absolute path of its built Node entry point or a CLI wrapper before running
`pnpm test:contract`. The entry point uses the [server configuration](../server/README.md), accepts port `0`, prints `Getriebe listening at
http://127.0.0.1:<port>` on startup, and handles SIGTERM. Any framework can
provide this launch interface. REST paths, demo BPMN and expected results are
the same for each target.

Set `GETRIEBE_TEST_POSTGRES_URL` to a disposable PostgreSQL database to include
PostgreSQL cases. The suite provisions an isolated schema for each case.
