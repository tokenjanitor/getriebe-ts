import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Duration } from "effect";
import { Cookies } from "effect/http";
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

function equalTokens(expected: string, received: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface BrowserSession {
  readonly actor: SessionActor | undefined;
  readonly cookie: Cookies.Cookie | undefined;
  csrf(): string;
  allows(token: string | undefined): boolean;
  signIn(actor: SessionActor): Cookies.Cookie;
  signOut(): Cookies.Cookie;
}

export function browserSessions(
  secure: boolean,
  clock: () => number = Date.now,
) {
  const sessions = new Map<string, SessionRecord>();
  const signingKey = randomBytes(32);
  let scheduledSweep = 0;
  const attributes = {
    path: "/api/v1",
    httpOnly: true,
    sameSite: "strict",
    secure,
  } as const;
  const option = (value: string, maxAge: number) =>
    Cookies.makeCookieUnsafe(cookieName, value, {
      ...attributes,
      maxAge: Duration.seconds(maxAge),
    });

  function signature(id: string): string {
    return createHmac("sha256", signingKey).update(id).digest("base64url");
  }

  function verifyCookie(value: string | undefined): string | undefined {
    const match = value?.match(/^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/);
    const id = match?.[1];
    const mac = match?.[2];
    return id !== undefined &&
      mac !== undefined &&
      equalTokens(signature(id), mac)
      ? id
      : undefined;
  }

  return {
    open(existing: string | undefined): BrowserSession {
      let id = verifyCookie(existing);
      let cookie: Cookies.Cookie | undefined;
      const now = clock();
      if (now >= scheduledSweep) {
        for (const [key, record] of sessions) {
          if (record.expiresAt <= now) sessions.delete(key);
        }
        scheduledSweep = now + 60_000;
      }
      function current(): SessionRecord | undefined {
        if (id === undefined) return undefined;
        const record = sessions.get(id);
        return record && record.expiresAt > clock() ? record : undefined;
      }
      function replace(record: SessionRecord | undefined) {
        if (id !== undefined) sessions.delete(id);
        if (record === undefined) {
          id = undefined;
          cookie = option("", 0);
        } else {
          id = randomToken();
          sessions.set(id, record);
          const maxAge = Math.ceil((record.expiresAt - clock()) / 1000);
          cookie = option(`${id}.${signature(id)}`, maxAge);
        }
        return cookie;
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
          replace({ csrf, expiresAt: clock() + sessionDurationMs });
          return csrf;
        },
        allows(token) {
          const csrf = current()?.csrf;
          return (
            csrf !== undefined &&
            token !== undefined &&
            equalTokens(csrf, token)
          );
        },
        signIn(actor) {
          return replace({
            csrf: randomToken(),
            expiresAt: actor.expiresAt,
            actor,
          });
        },
        signOut() {
          return replace(undefined);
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
