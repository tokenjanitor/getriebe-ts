import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from "@nestjs/common";
import type { NodeRequest } from "@nestjs/platform-node";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import type { SessionHandle } from "./sessions.ts";

@Injectable()
export class BrowserSessionGuard implements CanActivate {
  private readonly requests = new WeakMap<IncomingMessage, SessionHandle>();

  constructor(@Inject(serverRuntime) private readonly runtime: ServerRuntime) {}

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const request = http.getRequest<NodeRequest>();
    const response = http.getResponse<ServerResponse>();
    this.requests.set(request, this.runtime.sessions.open(request, response));
    return true;
  }

  get(request: IncomingMessage): SessionHandle {
    const session = this.requests.get(request);
    if (session === undefined)
      throw new Error("Browser session guard did not run");
    return session;
  }
}
