import type { IncomingMessage, ServerResponse } from "node:http";
import { Controller, Get, Inject, Param, Post, Req, Res } from "@nestjs/common";
import { ModelsService, type VersionQuery } from "../models/service.ts";
import type { PageQuery } from "./pagination.ts";
import { HttpProblem, problemDetails } from "./problems.ts";
import { endpoint, type HttpRequest, HttpTransport } from "./transport.ts";

type ModelParams = { modelId: string };
type VersionParams = { versionId: string };

function readXml(request: HttpRequest<{ Body: string }>): string {
  if (
    request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
    "application/xml"
  )
    throw new HttpProblem(
      415,
      "unsupported-media-type",
      "BPMN submission requires application/xml",
    );
  if (typeof request.body !== "string")
    throw new HttpProblem(
      400,
      "invalid-xml",
      "A BPMN XML document is required",
    );
  return request.body;
}

@Controller("api/v1")
export class ModelsController {
  constructor(
    @Inject(ModelsService) private readonly models: ModelsService,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  private submission(deploy: boolean) {
    return endpoint<{ Body: string }>(
      { bodyLimit: 1_000_000, xml: true, noStore: true },
      async (request, reply) => {
        const result = await this.models.submit(
          request.session.actor,
          readXml(request),
          deploy,
        );
        switch (result.kind) {
          case "validation":
            return result.validation;
          case "deployment":
            reply
              .code(201)
              .header(
                "Location",
                `/api/v1/deployments/${result.deployment.id}`,
              );
            return result.deployment;
          case "malformed":
          case "not-deployable": {
            const problem =
              result.kind === "malformed"
                ? problemDetails(400, "invalid-xml", "Invalid BPMN XML")
                : problemDetails(
                    422,
                    "invalid-model",
                    "Model is not deployable",
                  );
            reply.code(problem.status).type("application/problem+json");
            return { ...problem, validation: result.validation };
          }
        }
      },
    );
  }

  private readonly validation = this.submission(false);
  private readonly deployment = this.submission(true);

  @Post("model-validations")
  validate(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.http.run(this.validation, request, response, {});
  }

  @Post("deployments")
  deploy(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.http.run(this.deployment, request, response, {});
  }

  private readonly deploymentDetails = endpoint<{
    Params: { deploymentId: string };
  }>({ noStore: true }, (request) =>
    this.models.deployment(request.session.actor, request.params.deploymentId),
  );

  @Get("deployments/:deploymentId")
  getDeployment(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("deploymentId") deploymentId: string,
  ) {
    return this.http.run(this.deploymentDetails, request, response, {
      deploymentId,
    });
  }

  private readonly modelList = endpoint<{ Querystring: PageQuery }>(
    { noStore: true },
    (request) => this.models.models(request.session.actor, request.query),
  );

  @Get("models")
  listModels(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.http.run(this.modelList, request, response, {});
  }

  private readonly modelDetails = endpoint<{ Params: ModelParams }>(
    { noStore: true },
    (request) =>
      this.models.model(request.session.actor, request.params.modelId),
  );

  @Get("models/:modelId")
  getModel(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("modelId") modelId: string,
  ) {
    return this.http.run(this.modelDetails, request, response, { modelId });
  }

  private readonly versions = endpoint<{
    Params: ModelParams;
    Querystring: VersionQuery;
  }>({ noStore: true }, (request) =>
    this.models.versions(
      request.session.actor,
      request.params.modelId,
      request.query,
    ),
  );

  @Get("models/:modelId/versions")
  listVersions(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("modelId") modelId: string,
  ) {
    return this.http.run(this.versions, request, response, { modelId });
  }

  private readonly history = endpoint<{
    Params: ModelParams;
    Querystring: PageQuery;
  }>({ noStore: true }, (request) =>
    this.models.history(
      request.session.actor,
      request.params.modelId,
      request.query,
    ),
  );

  @Get("models/:modelId/history")
  getHistory(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("modelId") modelId: string,
  ) {
    return this.http.run(this.history, request, response, { modelId });
  }

  private readonly version = endpoint<{ Params: VersionParams }>(
    { noStore: true },
    (request) =>
      this.models.version(request.session.actor, request.params.versionId),
  );

  @Get("model-versions/:versionId")
  getVersion(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("versionId") versionId: string,
  ) {
    return this.http.run(this.version, request, response, { versionId });
  }

  private readonly bpmn = endpoint<{ Params: VersionParams }>(
    { noStore: true },
    async (request, reply) => {
      const xml = await this.models.bpmn(
        request.session.actor,
        request.params.versionId,
      );
      reply
        .type("application/xml; charset=utf-8")
        .header("Content-Security-Policy", "sandbox")
        .header("X-Content-Type-Options", "nosniff");
      return xml;
    },
  );

  @Get("model-versions/:versionId/bpmn")
  getBpmn(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("versionId") versionId: string,
  ) {
    return this.http.run(this.bpmn, request, response, { versionId });
  }

  private readonly startDataSchema = endpoint<{ Params: VersionParams }>(
    { noStore: true },
    (request) =>
      this.models.startDataSchema(
        request.session.actor,
        request.params.versionId,
      ),
  );

  @Get("model-versions/:versionId/start-data-schema")
  getStartDataSchema(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("versionId") versionId: string,
  ) {
    return this.http.run(this.startDataSchema, request, response, {
      versionId,
    });
  }

  private setArchived(archived: boolean) {
    return endpoint<{ Params: VersionParams }>(
      { noStore: true },
      async (request, reply) => {
        if (request.body !== undefined)
          throw new HttpProblem(
            400,
            "unexpected-body",
            "This operation takes no request body",
          );
        await this.models.archive(
          request.session.actor,
          request.params.versionId,
          archived,
        );
        reply.code(204);
      },
    );
  }

  private readonly archive = this.setArchived(true);
  private readonly reactivate = this.setArchived(false);

  @Post("model-versions/:versionId/archive")
  archiveVersion(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("versionId") versionId: string,
  ) {
    return this.http.run(this.archive, request, response, { versionId });
  }

  @Post("model-versions/:versionId/reactivate")
  reactivateVersion(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param("versionId") versionId: string,
  ) {
    return this.http.run(this.reactivate, request, response, { versionId });
  }

  private readonly capabilityReport = endpoint({ noStore: true }, (request) =>
    this.models.capabilities(request.session.actor),
  );

  @Get("capabilities")
  capabilities(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
  ) {
    return this.http.run(this.capabilityReport, request, response, {});
  }
}
