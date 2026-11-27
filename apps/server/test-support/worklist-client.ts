import type { FastifyInstance } from "fastify";
import { loginSession, sessionHeaders } from "./session-client.ts";

export { orderApprovalXml } from "../../server-test/support/workflow-fixtures.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export async function signedClient(
  app: FastifyInstance,
  username: string,
  password = username,
) {
  const session = await loginSession(app, username, password);
  return (method: Method, path: string, payload?: object | string) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        ...sessionHeaders(session),
        ...(typeof payload === "string"
          ? { "Content-Type": "application/xml" }
          : {}),
      },
      ...(payload === undefined ? {} : { payload }),
    });
}
