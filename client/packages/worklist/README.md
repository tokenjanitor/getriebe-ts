# React worklist

`Worklist` is an embeddable React component for a Getriebe browser session.
The host signs in, owns the client and decides how and where to present a task.
The component does not contain credentials or a task form.

```tsx
import { Worklist } from "@getriebe/worklist";
import "@getriebe/worklist/functional.css";
import "@getriebe/worklist/theme.css"; // optional

<Worklist
  client={client}
  onOpenTask={(task) => openTaskInHost(task)}
  onSessionExpired={() => showSignIn()}
/>;
```

Provide a stable `client` from `@getriebe/http-client`. The callback receives a
summary; the host chooses any further task interaction and form. On session
expiry the component stops requests and calls the callback once. After signing
in again, remount it (or supply a new client) to restart it.

The list starts at the first page, loads more on request, and refreshes the
first page every 30 seconds by default. Set `refreshIntervalMs` to a positive
interval in milliseconds, or `0` to disable periodic refresh. `pageSize`
defaults to 25. A refresh replaces previously loaded pages; filters apply only
to the loaded pages. Available means the server offered `claim`; assigned
includes personal assignments and claimed tasks. The server's actions can
change between rendering and a command. On a conflict the component reports
it and reloads; it never retries the action. After a command and successful refresh, keyboard focus returns to the task’s
Open button, or Refresh if the task is no longer shown. The component does not
move focus if the user has moved it elsewhere while the request was in flight.
A 401 notifies the host.

Import the functional CSS even when replacing the optional theme. It scopes its
selectors to the component and does not install a global reset. Typical host
rules are countered, but arbitrary high-specificity or `!important` rules
can override it. Internal class names are not a stable public API. The public
custom properties can be set on the component's ancestor:

| Token                | Default                                    | Purpose                          |
| -------------------- | ------------------------------------------ | -------------------------------- |
| `--gt-font-family`   | `system-ui, sans-serif`                    | Text family                      |
| `--gt-font-size`     | `1rem`                                     | Base text size                   |
| `--gt-space`         | `0.75rem`                                  | Layout gap and row padding       |
| `--gt-focus`         | `#176b89`                                  | Keyboard focus outline           |
| `--gt-text`          | `#1a3036`                                  | Theme text and control text      |
| `--gt-surface`       | `#fff`                                     | Theme background                 |
| `--gt-border`        | `#aabfc2` for rows, `#809a9e` for controls | Theme borders                    |
| `--gt-control`       | `#eef4f4`                                  | Theme control background         |
| `--gt-control-hover` | `#dcebec`                                  | Theme hovered control background |
| `--gt-radius`        | `0.25rem`                                  | Theme control corner radius      |
| `--gt-alert`         | `#8a3521`                                  | Theme error text                 |

The host is responsible for readable token combinations and any host-side
form accessibility. The worklist uses no dialog or portal.
