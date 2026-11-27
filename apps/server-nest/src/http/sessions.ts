import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import type { NodeRequest } from "@nestjs/platform-node";
import type { SessionActor } from "../auth/accounts.ts";
import { HttpProblem, unauthorized } from "./problems.ts";

const cookieName = "getriebe_session";
export const sessionDurationMs = 8 * 60 * 60 * 1_000;
const anonymousLifetime = 30 * 60 * 1_000;
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

interface Session {
  readonly actor?: SessionActor;
  readonly token: string;
  readonly expiresAt: number;
}

export interface SessionHandle {
  readonly actor: SessionActor | undefined;
  csrfToken(): string;
  regenerate(actor: SessionActor): void;
  destroy(): void;
}

function token(): string {
  return randomBytes(32).toString("base64url");
}

function equalToken(received: string, expected: string): boolean {
  const candidate = Buffer.from(received);
  const actual = Buffer.from(expected);
  return (
    candidate.length === actual.length && timingSafeEqual(candidate, actual)
  );
}

export function isLoopback(address: string): boolean {
  const ip = address.toLowerCase().replace(/^::ffff:/, "");
  return ip === "::1" || (ip.startsWith("127.") && isIP(ip) === 4);
}

export class BrowserSessions {
  private readonly secret = randomBytes(32);
  private readonly sessions = new Map<string, Session>();
  private readonly prune = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
  }, 60_000).unref();

  constructor(private readonly secure: boolean) {}

  close(): void {
    clearInterval(this.prune);
    this.sessions.clear();
  }

  private signature(id: string): string {
    return createHmac("sha256", this.secret).update(id).digest("base64url");
  }

  private read(request: IncomingMessage): string | undefined {
    for (const part of request.headers.cookie?.split(";") ?? []) {
      const entry = part.trim();
      if (!entry.startsWith(`${cookieName}=`)) continue;
      const signed = entry.slice(cookieName.length + 1);
      const parts = signed.split(".");
      const [id, signature] = parts;
      if (
        parts.length === 2 &&
        id &&
        signature &&
        equalToken(signature, this.signature(id))
      )
        return id;
      return undefined;
    }
    return undefined;
  }

  private externalOrigin(request: NodeRequest): string | undefined {
    const trusted =
      this.secure && isLoopback(request.socket.remoteAddress ?? "");
    const forwarded = trusted ? request.headers["x-forwarded-host"] : undefined;
    const host =
      (typeof forwarded === "string"
        ? forwarded.split(",")[0]?.trim()
        : undefined) ?? request.headers.host;
    if (typeof host !== "string" || !/^[\w.:[\]-]+$/.test(host))
      return undefined;
    try {
      return new URL(`${request.protocol}://${host}`).origin;
    } catch {
      return undefined;
    }
  }

  open(request: NodeRequest, response: ServerResponse): SessionHandle {
    let id = this.read(request);
    let value = id === undefined ? undefined : this.sessions.get(id);
    if (value && value.expiresAt <= Date.now()) value = undefined;
    const method = request.method ?? "GET";
    if (!safeMethods.has(method)) {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== this.externalOrigin(request))
        throw new HttpProblem(
          403,
          "origin-not-allowed",
          "Request origin is not allowed",
        );
      if (
        !(method === "POST" && request.route?.path === "/api/v1/login") &&
        value?.actor === undefined
      )
        throw unauthorized();
      const csrf = request.headers["x-csrf-token"];
      if (
        value === undefined ||
        typeof csrf !== "string" ||
        !equalToken(csrf, value.token)
      )
        throw new HttpProblem(
          403,
          "invalid-csrf-token",
          "A valid CSRF token is required",
        );
    }
    const attributes = `Path=/api/v1; HttpOnly; SameSite=Strict${this.secure ? "; Secure" : ""}`;
    const replace = (actor?: SessionActor) => {
      if (id !== undefined) this.sessions.delete(id);
      id = token();
      const expiresAt = actor?.expiresAt ?? Date.now() + anonymousLifetime;
      value = {
        ...(actor === undefined ? {} : { actor }),
        token: token(),
        expiresAt,
      };
      this.sessions.set(id, value);
      const maxAge = Math.ceil((expiresAt - Date.now()) / 1_000);
      response.setHeader(
        "Set-Cookie",
        `${cookieName}=${id}.${this.signature(id)}; Max-Age=${maxAge}; ${attributes}`,
      );
      return value.token;
    };
    return {
      get actor() {
        return value?.actor;
      },
      csrfToken: () => value?.token ?? replace(),
      regenerate: (actor) => {
        replace(actor);
      },
      destroy: () => {
        if (id !== undefined) this.sessions.delete(id);
        value = undefined;
        response.setHeader(
          "Set-Cookie",
          `${cookieName}=; Max-Age=0; ${attributes}`,
        );
      },
    };
  }
}
