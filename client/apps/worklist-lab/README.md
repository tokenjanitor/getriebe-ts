# Worklist embedding lab

This development harness mounts the same component in two differently styled
hosts, including deliberately broad host element rules. It is not a complete
workflow application. Start a local Getriebe server, install the workspace and
build the packages, then run:

```sh
pnpm install --frozen-lockfile
pnpm dev:worklist
```

The development server listens on loopback and proxies `/api` to
`http://127.0.0.1:3000`. Set `GETRIEBE_API_ORIGIN` to use another local server.
Sign in as a user with visible tasks. The host displays the task summary passed to its callback. For the
_Parallel order checks_ showcase, claim a document-check task, open it in
the worklist, and choose **Complete document check**. That example has no
result fields.

For the purchase order example, claim and open **Approve purchase request**.
Enter the order and supplier IDs in the host form. Refresh the Worklist to
load a task created by a subsequent message or timer. See the
[purchase order walkthrough](../../../apps/server/examples/purchase-order/README.md).
