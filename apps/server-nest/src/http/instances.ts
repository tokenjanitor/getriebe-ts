import type { IncomingMessage, ServerResponse } from "node:http";
import { Controller, Get, Inject, Param, Post, Req, Res } from "@nestjs/common";
import {
  type InstanceQuery,
  InstancesService,
  type StartRequest,
} from "../instances/service.ts";
import { endpoint, HttpTransport } from "./transport.ts";

@Controller("api/v1")
export class InstancesController {
  constructor(
    @Inject(InstancesService) private readonly instances: InstancesService,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  private readonly startInstance = endpoint<{
    Params: { modelId: string };
    Body: StartRequest;
  }>(
    {
      noStore: true,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            versionId: { type: "string", minLength: 1, maxLength: 128 },
            data: {},
          },
        },
      },
    },
    async (request, reply) => {
      const instance = await this.instances.start(
        request.session.actor,
        request.params.modelId,
        request.body,
      );
      reply.code(201).header("Location", `/api/v1/instances/${instance.id}`);
      return instance;
    },
  );

  @Post("models/:modelId/instances")
  start(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("modelId") modelId: string,
  ) {
    return this.http.run(this.startInstance, request, response, { modelId });
  }

  private readonly instanceList = endpoint<{ Querystring: InstanceQuery }>(
    { noStore: true },
    (request) => this.instances.list(request.session.actor, request.query),
  );

  @Get("instances")
  list(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.http.run(this.instanceList, request, response, {});
  }

  private readonly instanceDetails = endpoint<{
    Params: { instanceId: string };
  }>({ noStore: true }, (request) =>
    this.instances.details(request.session.actor, request.params.instanceId),
  );

  @Get("instances/:instanceId")
  details(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("instanceId") instanceId: string,
  ) {
    return this.http.run(this.instanceDetails, request, response, {
      instanceId,
    });
  }
}
