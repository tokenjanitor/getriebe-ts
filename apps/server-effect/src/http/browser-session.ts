import { randomBytes, timingSafeEqual } from "node:crypto";
import type { SessionActor } from "../auth/accounts.ts";
import { HttpProblem, unauthorized } from "./problems.ts";

export const sessionDurationMs = 8 * 60 * 60 * 1000;
export const cookieName = "getriebe_session";

interface SessionRecord {
  readonly csrf: string;
  readonly expiresAt: number;
  readonly actor?: SessionActor;
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface BrowserSession {
  readonly actor: SessionActor | undefined;
  readonly cookie: string | undefined;
  csrf(): string;
  allows(token: string | undefined): boolean;
  signIn(actor: SessionActor): void;
  signOut(): void;
}

export function browserSessions(secure: boolean) {
  const sessions = new Map<string, SessionRecord>();
  let scheduledSweep = 0;
  const attributes = `Path=/api/v1; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
  return {
    open(existing: string | undefined): BrowserSession {
      let id = existing;
      let cookie: string | undefined;
      if (Date.now() >= scheduledSweep) {
        const now = Date.now();
        for (const [key, record] of sessions) {
          if (record.expiresAt <= now) sessions.delete(key);
        }
        scheduledSweep = now + 60_000;
      }
      function current(): SessionRecord | undefined {
        if (id === undefined) return undefined;
        const record = sessions.get(id);
        return record && record.expiresAt > Date.now() ? record : undefined;
      }
      function replace(record: SessionRecord | undefined) {
        if (id !== undefined) sessions.delete(id);
        if (record === undefined) {
          id = undefined;
          cookie = `${cookieName}=; ${attributes}; Max-Age=0`;
        } else {
          id = randomToken();
          sessions.set(id, record);
          cookie = `${cookieName}=${id}; ${attributes}; Max-Age=${Math.ceil((record.expiresAt - Date.now()) / 1000)}`;
        }
      }
      return {
        get actor() {
          return current()?.actor;
        },
        get cookie() {
          return cookie;
        },
        csrf() {
          const previous = current();
          if (previous !== undefined) return previous.csrf;
          const csrf = randomToken();
          replace({ csrf, expiresAt: Date.now() + sessionDurationMs });
          return csrf;
        },
        allows(token) {
          const csrf = current()?.csrf;
          if (csrf === undefined || token === undefined) return false;
          const expected = Buffer.from(csrf);
          const received = Buffer.from(token);
          return (
            expected.length === received.length &&
            timingSafeEqual(expected, received)
          );
        },
        signIn(actor) {
          replace({ csrf: randomToken(), expiresAt: actor.expiresAt, actor });
        },
        signOut() {
          replace(undefined);
        },
      };
    },
  };
}

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export function verifyBrowserWrite(
  method: string,
  login: boolean,
  headers: Readonly<Record<string, string | undefined>>,
  origin: string | undefined,
  session: BrowserSession,
): void {
  if (safeMethods.has(method)) return;
  if (headers.origin !== undefined && headers.origin !== origin) {
    throw new HttpProblem(
      403,
      "origin-not-allowed",
      "Request origin is not allowed",
    );
  }
  if (!login && session.actor === undefined) throw unauthorized();
  if (!session.allows(headers["x-csrf-token"])) {
    throw new HttpProblem(
      403,
      "invalid-csrf-token",
      "A valid CSRF token is required",
    );
  }
}
