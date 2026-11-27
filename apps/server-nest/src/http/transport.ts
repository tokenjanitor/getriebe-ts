import type { IncomingMessage, ServerResponse } from "node:http";
import { Inject, Injectable } from "@nestjs/common";
import type { NodeRequest } from "@nestjs/platform-node";
import { Ajv } from "ajv";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import { BrowserSessionGuard } from "./browser-session-guard.ts";
import { HttpProblem } from "./problems.ts";
import type { SessionHandle } from "./sessions.ts";

type Fields = { Params?: unknown; Querystring?: unknown; Body?: unknown };

export interface HttpRequest<F extends Fields = Fields> {
  readonly headers: IncomingMessage["headers"];
  readonly params: F extends { Params: infer P } ? P : unknown;
  readonly query: F extends { Querystring: infer Q } ? Q : unknown;
  readonly body: F extends { Body: infer B } ? B : unknown;
  readonly session: SessionHandle;
}

export class HttpReply {
  constructor(private readonly response: ServerResponse) {}

  code(status: number): this {
    this.response.statusCode = status;
    return this;
  }

  header(name: string, value: string): this {
    this.response.setHeader(name, value);
    return this;
  }

  type(contentType: string): this {
    return this.header("Content-Type", contentType);
  }

  send(value?: unknown): void {
    if (value === undefined) {
      this.response.end();
      return;
    }
    if (typeof value === "string") {
      if (!this.response.hasHeader("Content-Type"))
        this.type("text/plain; charset=utf-8");
      this.response.end(value);
      return;
    }
    if (!this.response.hasHeader("Content-Type"))
      this.type("application/json; charset=utf-8");
    this.response.end(JSON.stringify(value));
  }
}

type EndpointOptions<F extends Fields> = {
  readonly bodyLimit?: number;
  readonly schema?: { readonly body: object };
  readonly config?: {
    readonly rateLimit: {
      readonly max: number;
      readonly timeWindow: "1 minute";
    };
  };
  readonly preValidation?: (request: HttpRequest<F>) => unknown;
  readonly xml?: boolean;
  readonly noStore?: boolean;
};

interface Endpoint<F extends Fields> {
  readonly options: EndpointOptions<F>;
  readonly run: (request: HttpRequest<F>, reply: HttpReply) => unknown;
  readonly validate?: (body: unknown) => boolean;
}

const schemas = new Ajv({
  ownProperties: true,
  coerceTypes: false,
  removeAdditional: false,
  useDefaults: false,
});

export function endpoint<F extends Fields = Fields>(
  options: EndpointOptions<F>,
  run: Endpoint<F>["run"],
): Endpoint<F> {
  return {
    options,
    run,
    ...(options.schema === undefined
      ? {}
      : { validate: schemas.compile(options.schema.body) }),
  };
}

const invalidRequest = () =>
  new HttpProblem(400, "invalid-request", "Invalid request");

async function readBody(
  request: IncomingMessage,
  limit: number,
  xml: boolean,
): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  const tooLarge = () =>
    new HttpProblem(413, "payload-too-large", "Request body is too large");
  if (contentLength !== undefined && Number(contentLength) > limit) {
    request.resume();
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({
    destroyOnReturn: false,
  }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  const type = request.headers["content-type"]
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (type === "text/plain") return Buffer.concat(chunks).toString("utf8");
  if (type === "application/xml" && xml) {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(chunks),
      );
    } catch {
      throw new HttpProblem(400, "invalid-xml", "BPMN XML must be UTF-8");
    }
  }
  if (type !== "application/json")
    throw new HttpProblem(
      415,
      "unsupported-media-type",
      "Unsupported request media type",
    );
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(chunks),
      ),
      (key, value: unknown) => {
        if (
          key === "__proto__" ||
          (key === "constructor" &&
            typeof value === "object" &&
            value !== null &&
            Object.hasOwn(value, "prototype"))
        ) {
          throw invalidRequest();
        }
        return value;
      },
    ) as unknown;
  } catch {
    throw invalidRequest();
  }
}

@Injectable()
export class HttpTransport {
  private readonly rateLimits = new Map<
    string,
    { remaining: number; expires: number }
  >();

  constructor(
    @Inject(serverRuntime) private readonly runtime: ServerRuntime,
    @Inject(BrowserSessionGuard) private readonly sessions: BrowserSessionGuard,
  ) {}

  private rateLimit(
    request: NodeRequest,
    response: ServerResponse,
    max: number,
  ): void {
    const now = Date.now();
    for (const [key, window] of this.rateLimits) {
      if (window.expires <= now) this.rateLimits.delete(key);
    }
    const key = JSON.stringify([request.route?.path, request.ip]);
    const window = this.rateLimits.get(key) ?? {
      remaining: max,
      expires: now + 60_000,
    };
    this.rateLimits.set(key, window);
    response.setHeader("X-RateLimit-Limit", max);
    response.setHeader(
      "X-RateLimit-Remaining",
      Math.max(window.remaining - 1, 0),
    );
    if (window.remaining <= 0) {
      response.setHeader(
        "Retry-After",
        Math.ceil((window.expires - now) / 1_000),
      );
      throw new HttpProblem(429, "too-many-requests", "Too many requests");
    }
    window.remaining--;
  }

  async run<F extends Fields>(
    action: Endpoint<F>,
    incoming: IncomingMessage,
    response: ServerResponse,
    params: Record<string, string>,
  ): Promise<void> {
    const { config, bodyLimit, xml, noStore, preValidation } = action.options;
    const raw = incoming as NodeRequest;
    response.statusCode = 200;
    if (noStore) response.setHeader("Cache-Control", "no-store");

    const session = this.sessions.get(raw);
    if (config) this.rateLimit(raw, response, config.rateLimit.max);
    const body = await readBody(raw, bodyLimit ?? 1_048_576, xml ?? false);
    const request = {
      headers: raw.headers,
      params,
      query: raw.query,
      body,
      session,
    } as HttpRequest<F>;
    await preValidation?.(request);
    if (action.validate && !action.validate(request.body))
      throw invalidRequest();
    const reply = new HttpReply(response);
    const result = await action.run(request, reply);
    if (!response.writableEnded) reply.send(result);
    if (raw.method === "POST" && response.statusCode < 400)
      this.runtime.runner.wake();
  }
}
