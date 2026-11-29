# Purchase order messaging

With the TypeScript workspace dependencies installed, run:

```sh
pnpm example:purchase-order-messages
```

The script starts an isolated Effect server with SQLite and deploys
`purchase-order.bpmn` together with both XSD files in this directory.
It uses the Worklist HTTP API to claim and complete **Approve purchase
request**. The supplier accepts the outgoing order and submits a
confirmation with the same order ID. The first run prints a `consumed`
receipt and a `message` winner. The second run waits for **Follow up with
supplier**, submits after the timer wins, and prints a `late` receipt.
The follow-up stays open.

## Use the browser Worklist

Run `pnpm example:purchase-order-messages --serve` and copy the printed
loopback origin. In a second terminal, use that origin:

```sh
GETRIEBE_API_ORIGIN=http://127.0.0.1:PORT pnpm dev:worklist
```

Open the URL printed by Vite. Use a third terminal to submit a request:

```sh
node apps/server/examples/purchase-order/erp.ts http://127.0.0.1:PORT ERP-4711 1250.50
```

Sign in as `reviewer` with password `reviewer`. Refresh the Worklist if
you submitted after opening it. Claim and open **Approve purchase
request** and complete it with `purchaseOrderId` set to `PO-4711` and
`supplierId` set to `SUPPLIER-1`. The server terminal prints the order
accepted by the supplier and its outgoing message ID. Within the
ten-second wait window, send the confirmation:

```sh
node apps/server/examples/purchase-order/supplier.ts http://127.0.0.1:PORT PO-4711
```

Use a fresh request and order ID for another run. To exercise the other
outcome, wait ten seconds and refresh to see **Follow up with supplier** before sending the
confirmation. The returned receipt then says `late`. The instance detail
contains the winning outcome and receipt time. The same ERP command with
the same ID and amount returns its original receipt. The demo server uses
an in-memory database and loopback-only connections.

Open the BPMN file and both XSD files together in Modeler to inspect the
message contracts, field mappings, and CorrelationKey. Validate and deploy
the same bundle against the running demo server.
