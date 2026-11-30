import assert from "node:assert/strict";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

export type InventoryEnvironment = "test" | "production";

export function inventoryProfile(environment: InventoryEnvironment) {
  return environment === "test"
    ? ({ header: "X-Inventory-Key", format: "raw", port: 4101 } as const)
    : ({ header: "Authorization", format: "bearer", port: 4102 } as const);
}

function send(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (!Buffer.isBuffer(chunk))
      throw new TypeError("Expected a request buffer");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type Intercept = (
  sku: string,
  request: IncomingMessage,
  response: ServerResponse,
) => boolean;

export async function startInventory(
  environment: InventoryEnvironment,
  secret: string,
  port: number = inventoryProfile(environment).port,
  intercept?: Intercept,
) {
  const { header, format } = inventoryProfile(environment);
  const authValue = format === "raw" ? secret : `Bearer ${secret}`;
  const calls: { method: "GET" | "POST"; sku: string; quantity?: string }[] =
    [];
  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.headers[header.toLowerCase()] !== authValue) {
      send(response, 401, { error: "Authentication required" });
      return;
    }
    const target = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && target.pathname === "/api/stock") {
      const sku = target.searchParams.get("sku");
      if (!sku) {
        send(response, 400, { error: "Expected a product code" });
        return;
      }
      calls.push({ method: "GET", sku });
      if (intercept?.(sku, request, response)) return;
      send(response, 200, { available: true });
      return;
    }
    if (request.method === "POST" && target.pathname === "/api/reservations") {
      const payload = await readBody(request);
      if (
        payload === null ||
        typeof payload !== "object" ||
        !("sku" in payload) ||
        typeof payload.sku !== "string" ||
        !("quantity" in payload) ||
        typeof payload.quantity !== "string" ||
        !/^[1-9][0-9]*$/u.test(payload.quantity) ||
        request.headers["content-type"] !== "application/json"
      ) {
        send(response, 400, {
          error: "Expected a product code and a positive quantity string",
        });
        return;
      }
      const { sku, quantity } = payload;
      calls.push({ method: "POST", sku, quantity });
      if (intercept?.(sku, request, response)) return;
      send(response, 201, { id: `${environment}-${sku}`, reserved: true });
      return;
    }
    if (
      request.method === "POST" &&
      target.pathname === "/api/delivery-reservations"
    ) {
      const payload = await readBody(request);
      if (
        payload === null ||
        typeof payload !== "object" ||
        !("slotId" in payload) ||
        typeof payload.slotId !== "string" ||
        !("warehouseId" in payload) ||
        typeof payload.warehouseId !== "string" ||
        !payload.warehouseId ||
        request.headers["content-type"] !== "application/json"
      ) {
        send(response, 400, { error: "Expected a slot ID and a warehouse ID" });
        return;
      }
      if (payload.slotId === "closed") {
        send(response, 409, { code: "slot_closed" });
        return;
      }
      if (payload.slotId !== "morning" && payload.slotId !== "afternoon") {
        send(response, 409, { code: "slot_not_found" });
        return;
      }
      send(response, 201, {
        reservationId: `${environment}-${payload.warehouseId}-${payload.slotId}`,
      });
      return;
    }
    send(response, 404, { error: "Unknown inventory operation" });
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch(() =>
      send(response, 400, { error: "Invalid inventory request" }),
    );
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/`,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      ),
  };
}

if (import.meta.main) {
  const [environment] = process.argv.slice(2);
  const secret = process.env.INVENTORY_DEMO_SECRET;
  if ((environment !== "test" && environment !== "production") || !secret)
    throw new Error("Set INVENTORY_DEMO_SECRET and pass test or production");
  const inventory = await startInventory(environment, secret);
  console.log(
    `Inventory simulator (${environment}) listening at ${inventory.baseUrl}`,
  );
}
