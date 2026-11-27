import assert from "node:assert/strict";
import { createConnection, createServer, type Socket } from "node:net";
import type { TestContext } from "vitest";

export type CommitOutcome = "committed" | "rolled-back";

export function isLoopbackPostgres(connectionString: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(
    new URL(connectionString).hostname,
  );
}

// PostgreSQL v3 frames have a one-byte tag and a length that includes itself.
// Only the first frontend packet (StartupMessage) has no tag.
function packets(initialStartup: boolean, accept: (packet: Buffer) => void) {
  let startup = initialStartup;
  let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    while (true) {
      const offset = startup ? 0 : 1;
      if (buffered.length < offset + 4) return;
      const size = offset + buffered.readUInt32BE(offset);
      if (buffered.length < size) return;
      const packet = buffered.subarray(0, size);
      buffered = buffered.subarray(size);
      accept(packet);
      startup = false;
    }
  };
}

function frontendSql() {
  const statements = new Map<string, string>();
  return (packet: Buffer) => {
    const tag = packet[0];
    if (tag === 0x51) return packet.toString("utf8", 5, packet.indexOf(0, 5)); // Query
    if (tag !== 0x50 && tag !== 0x42) return undefined;
    const firstEnd = packet.indexOf(0, 5);
    const secondEnd = packet.indexOf(0, firstEnd + 1);
    const second = packet.toString("utf8", firstEnd + 1, secondEnd);
    if (tag === 0x50) {
      statements.set(packet.toString("utf8", 5, firstEnd), second); // Parse
      return undefined;
    }
    return statements.get(second); // Bind, including cached named statements
  };
}

// This relay is test-only and supports plaintext connections to loopback.
export async function postgresCommitRelay(
  context: TestContext,
  connectionString: string,
) {
  assert.ok(isLoopbackPostgres(connectionString));
  const target = new URL(connectionString);
  const sockets = new Set<Socket>();
  let requested: CommitOutcome | undefined;
  let observed: CommitOutcome | undefined;
  const relay = createServer((frontend) => {
    const upstream = createConnection({
      host: target.hostname.replace(/^\[|\]$/g, ""),
      port: Number(target.port || 5432),
    });
    sockets.add(frontend);
    sockets.add(upstream);
    let closing: CommitOutcome | undefined;
    let forwardingExtendedCommit = false;
    let writes = false;
    let startup = true;
    const sqlForPacket = frontendSql();
    const close = () => {
      frontend.destroy();
      upstream.destroy();
    };
    frontend.on("error", close);
    upstream.on("error", close);
    frontend.once("close", () => {
      sockets.delete(frontend);
      upstream.destroy();
    });
    upstream.once("close", () => {
      sockets.delete(upstream);
      frontend.destroy();
    });
    upstream.once("end", () => {
      // EOF without forwarding COMMIT makes PostgreSQL abort the open transaction.
      if (closing === "rolled-back") observed = closing;
      close();
    });

    const readBackend = packets(false, (packet) => {
      if (packet[0] === 0x43 && packet.toString("utf8", 5) === "COMMIT\0") {
        observed = "committed";
        close();
      } else if (packet[0] === 0x45) {
        close();
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      if (closing === "committed") {
        readBackend(chunk);
      } else if (closing === undefined) {
        frontend.write(chunk);
      }
    });
    frontend.on(
      "data",
      packets(true, (packet) => {
        if (closing !== undefined) {
          if (forwardingExtendedCommit) {
            upstream.write(packet);
            if (packet[0] === 0x53) forwardingExtendedCommit = false; // Sync
          }
          return;
        }
        const sql = startup ? undefined : sqlForPacket(packet);
        startup = false;
        if (sql?.startsWith("BEGIN")) writes = false;
        if (/^(INSERT INTO|DELETE FROM) getriebe_record\b/.test(sql ?? ""))
          writes = true;
        if (sql === "COMMIT" && writes && requested !== undefined) {
          closing = requested;
          requested = undefined;
          if (closing === "rolled-back") upstream.end();
          else {
            forwardingExtendedCommit = packet[0] === 0x42; // Bind
            upstream.write(packet);
          }
          return;
        }
        upstream.write(packet);
      }),
    );
  });

  context.onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    if (relay.listening) {
      await new Promise<void>((resolve, reject) => {
        relay.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(0, "127.0.0.1", resolve);
  });
  const address = relay.address();
  assert.ok(address && typeof address === "object");
  const viaRelay = new URL(connectionString);
  viaRelay.hostname = "127.0.0.1";
  viaRelay.port = String(address.port);
  viaRelay.searchParams.set("sslmode", "disable");
  return {
    connectionString: viaRelay.href,
    interrupt(outcome: CommitOutcome) {
      requested = outcome;
    },
    outcome: () => observed,
  };
}
