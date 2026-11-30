import { HttpApi, OpenApi } from "effect/http-api";
import { adminGroup } from "./admin.ts";
import { adminOperationsGroup } from "./admin-operations.ts";
import { adminProblemGroup } from "./admin-problems.ts";
import { apiIdentifier } from "./api-support.ts";
import { browserSessionGroup, cookieHeader } from "./auth.ts";
import { cookieName } from "./browser-session.ts";
import { healthGroup } from "./health.ts";
import { instanceGroup } from "./instances.ts";
import { dispatchGroup } from "./message-dispatches.ts";
import { messageGroup } from "./messages.ts";
import { modelGroup } from "./models.ts";
import { serviceTaskGroup } from "./service-tasks.ts";
import { worklistGroup } from "./worklist.ts";

const methods = ["get", "post", "put", "patch", "delete"] as const;

function addBrowserContract(spec: OpenApi.OpenAPISpec): OpenApi.OpenAPISpec {
  spec.components.securitySchemes.sessionCookie = {
    type: "apiKey",
    in: "cookie",
    name: cookieName,
    description: "The current Getriebe session cookie.",
  };
  for (const [path, item] of Object.entries(spec.paths)) {
    if (path === "/api/v1/health/ready") continue;
    for (const method of methods) {
      const operation = item[method];
      if (operation === undefined) continue;
      operation.security =
        path === "/api/v1/session/csrf"
          ? [{}, { sessionCookie: [] }]
          : [{ sessionCookie: [] }];
      if (method !== "get") {
        operation.parameters.push({
          name: "X-CSRF-Token",
          in: "header",
          required: true,
          schema: { type: "string" },
          description: "The CSRF token obtained with the same session cookie.",
        });
      }
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!status.startsWith("2")) continue;
        response.headers = {
          ...response.headers,
          "cache-control": {
            required: true,
            schema: { const: "no-store", type: "string" },
          },
        };
        if (
          method === "post" &&
          (path === "/api/v1/login" || path === "/api/v1/logout")
        ) {
          const cookie = response.headers[cookieHeader];
          if (cookie !== undefined) cookie.required = true;
        }
      }
    }
  }
  return spec;
}

export const getriebeApi = HttpApi.make(apiIdentifier)
  .add(
    healthGroup,
    browserSessionGroup,
    adminGroup,
    adminProblemGroup,
    adminOperationsGroup,
    modelGroup,
    messageGroup,
    dispatchGroup,
    instanceGroup,
    serviceTaskGroup,
    worklistGroup,
  )
  .annotate(OpenApi.Title, "Getriebe HTTP API")
  .annotate(OpenApi.Version, "1.0.0")
  .annotate(
    OpenApi.Description,
    [
      "Run versioned BPMN processes and work with tasks, messages, and their execution history.",
      "Before login, obtain an anonymous session cookie and token from `GET /api/v1/session/csrf`. Login rotates the session. Fetch a new CSRF token with the new cookie before sending another write.",
      "Use the session cookie on authenticated requests and `X-CSRF-Token` from that session on writes. Browser clients use the same origin as the server. Other HTTP clients manage a cookie jar per session.",
      "A `503` with problem type `commit-unknown` means the write may have taken effect. Check the resource or attempt before repeating a write whose result is uncertain.",
    ].join("\n\n"),
  )
  .annotate(OpenApi.Transform, (spec) =>
    addBrowserContract(spec as OpenApi.OpenAPISpec),
  );

export function getriebeOpenApi() {
  return OpenApi.fromApi(getriebeApi);
}
