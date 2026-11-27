import type { BpmnCapability } from "@getriebe/bpmn";
import type { StorageTransaction } from "@getriebe/persistence";
import { Inject, Injectable } from "@nestjs/common";
import type { Account, SessionActor } from "../auth/accounts.ts";
import { requireActor } from "../auth/identity.ts";
import { type PageQuery, paginate } from "../http/pagination.ts";
import { HttpProblem } from "../http/problems.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import { capabilityReport } from "./registry.ts";
import {
  bindModelRoles,
  inspectModel,
  type ModelValidationReport,
} from "./validation.ts";
import {
  getDeployment,
  getModel,
  getModelVersion,
  hasVersionCapabilities,
  listModelHistory,
  listModels,
  listModelVersions,
  missingModel,
  missingVersion,
  newestStartableVersion,
  recordDeployment,
  type StoredModel,
  type StoredModelVersion,
  setArchived,
  startSchemaFor,
} from "./versions.ts";

export interface VersionQuery extends PageQuery {
  readonly includeArchived?: string;
}

type Session = SessionActor | undefined;

type Submission =
  | { readonly kind: "validation"; readonly validation: ModelValidationReport }
  | {
      readonly kind: "malformed" | "not-deployable";
      readonly validation: ModelValidationReport;
    }
  | {
      readonly kind: "deployment";
      readonly deployment: ReturnType<typeof deploymentView>;
    };

function canReadRegistry(account: Account): boolean {
  return (
    account.permissions.includes("admin") ||
    account.permissions.includes("model_manage")
  );
}

function assertModelManager(account: Account): void {
  if (!account.permissions.includes("model_manage"))
    throw new HttpProblem(403, "forbidden", "Modeling permission required");
}

function assertRegistryReader(account: Account): void {
  if (!canReadRegistry(account))
    throw new HttpProblem(
      403,
      "forbidden",
      "Modeling or administrator permission required",
    );
}

function versionView(version: StoredModelVersion) {
  const { id, modelId, deploymentId, deployedAt, versionNumber, archived } =
    version;
  return { id, modelId, deploymentId, deployedAt, versionNumber, archived };
}

function deploymentView(version: StoredModelVersion) {
  const {
    id: versionId,
    modelId,
    deploymentId: id,
    deployedAt,
    versionNumber,
    validation,
  } = version;
  return { id, modelId, versionId, deployedAt, versionNumber, validation };
}

function modelView(
  model: StoredModel,
  versions: readonly StoredModelVersion[],
  availableCapabilities: ReadonlySet<BpmnCapability>,
) {
  const latest = newestStartableVersion(versions, availableCapabilities);
  return {
    id: model.id,
    bpmnIdentity: model.bpmnIdentity,
    startable: latest !== undefined,
    ...(latest === undefined ? {} : { defaultVersionId: latest.id }),
  };
}

@Injectable()
export class ModelsService {
  constructor(@Inject(serverRuntime) private readonly runtime: ServerRuntime) {}

  private forActor<T>(
    session: Session,
    work: (tx: StorageTransaction, actor: Account) => T | Promise<T>,
  ): Promise<T> {
    return this.runtime.persistence.transaction(async (tx) =>
      work(tx, await requireActor(tx, session)),
    );
  }

  private asModelManager<T>(
    session: Session,
    work: (tx: StorageTransaction, actor: Account) => T | Promise<T>,
  ): Promise<T> {
    return this.forActor(session, (tx, actor) => {
      assertModelManager(actor);
      return work(tx, actor);
    });
  }

  private withModelRead<T>(
    session: Session,
    work: (
      tx: StorageTransaction,
      visible: (version: StoredModelVersion) => boolean,
    ) => Promise<T>,
  ): Promise<T> {
    return this.forActor(session, async (tx, actor) => {
      if (canReadRegistry(actor)) return work(tx, () => true);
      const { authorizedVersionIds, availableCapabilities } =
        this.runtime.modelRegistry;
      const versions = await authorizedVersionIds?.(tx, actor);
      const canStart = actor.permissions.includes("process_start");
      return work(
        tx,
        (version) =>
          (versions?.has(version.id) ?? false) ||
          (canStart &&
            !version.archived &&
            hasVersionCapabilities(version, availableCapabilities)),
      );
    });
  }

  async submit(
    session: Session,
    xml: string,
    deploy: boolean,
  ): Promise<Submission> {
    const { availableCapabilities, serviceHandlerContracts, behaviorLimits } =
      this.runtime.modelRegistry;
    // Parsing and model checking run before the write transaction, which also rechecks permission.
    await this.asModelManager(session, () => undefined);
    const inspection = inspectModel(xml, availableCapabilities, behaviorLimits);
    if (inspection.status === "rejected") {
      const validation = inspection.report;
      if (inspection.malformed) return { kind: "malformed", validation };
      return { kind: deploy ? "not-deployable" : "validation", validation };
    }

    return this.asModelManager(session, async (tx, actor) => {
      const { validation, roleBindings } = await bindModelRoles(
        tx,
        inspection,
        serviceHandlerContracts,
      );
      if (!deploy) return { kind: "validation", validation };
      if (!validation.deployable) return { kind: "not-deployable", validation };
      const version = await recordDeployment(
        tx,
        inspection.model,
        validation,
        roleBindings,
        actor,
      );
      return { kind: "deployment", deployment: deploymentView(version) };
    });
  }

  deployment(session: Session, deploymentId: string) {
    return this.forActor(session, async (tx, actor) => {
      assertRegistryReader(actor);
      const deployment = await getDeployment(tx, deploymentId);
      if (!deployment)
        throw new HttpProblem(
          404,
          "deployment-not-found",
          "Deployment not found",
        );
      return deploymentView(deployment);
    });
  }

  models(session: Session, query: PageQuery) {
    const { availableCapabilities } = this.runtime.modelRegistry;
    return this.withModelRead(session, async (tx, visible) => {
      const models = [];
      for (const model of await listModels(tx)) {
        const selected = (await listModelVersions(tx, model)).filter(visible);
        if (selected.length !== 0)
          models.push(modelView(model, selected, availableCapabilities));
      }
      return paginate("models", models, ({ id }) => id, query);
    });
  }

  model(session: Session, modelId: string) {
    return this.withModelRead(session, async (tx, visible) => {
      const model = await getModel(tx, modelId);
      if (!model) throw missingModel();
      const versions = (await listModelVersions(tx, model)).filter(visible);
      if (versions.length === 0) throw missingModel();
      return modelView(
        model,
        versions,
        this.runtime.modelRegistry.availableCapabilities,
      );
    });
  }

  versions(
    session: Session,
    modelId: string,
    { includeArchived, ...query }: VersionQuery,
  ) {
    return this.withModelRead(session, async (tx, visible) => {
      if (
        includeArchived !== undefined &&
        includeArchived !== "true" &&
        includeArchived !== "false"
      )
        throw new HttpProblem(
          400,
          "invalid-include-archived",
          "includeArchived must be true or false",
        );
      const model = await getModel(tx, modelId);
      if (!model) throw missingModel();
      const versions = (await listModelVersions(tx, model)).filter(visible);
      if (versions.length === 0) throw missingModel();
      const all = includeArchived === "true";
      return paginate(
        `model-versions:${modelId}:${all}`,
        versions.filter(({ archived }) => all || !archived).map(versionView),
        ({ versionNumber }) => String(versionNumber).padStart(16, "0"),
        query,
      );
    });
  }

  history(session: Session, modelId: string, query: PageQuery) {
    return this.forActor(session, async (tx, actor) => {
      assertRegistryReader(actor);
      if (!(await getModel(tx, modelId))) throw missingModel();
      return paginate(
        `model-history:${modelId}`,
        await listModelHistory(tx, modelId),
        ({ at, id }) => `${at}/${id}`,
        query,
      );
    });
  }

  private readVersion<T>(
    session: Session,
    versionId: string,
    read: (version: StoredModelVersion) => T,
  ): Promise<T> {
    return this.withModelRead(session, async (tx, visible) => {
      const version = await getModelVersion(tx, versionId);
      if (!version || !visible(version)) throw missingVersion();
      return read(version);
    });
  }

  version(session: Session, versionId: string) {
    return this.readVersion(session, versionId, (version) => ({
      ...versionView(version),
      validation: version.validation,
      roleBindings: version.roleBindings,
    }));
  }

  bpmn(session: Session, versionId: string) {
    return this.readVersion(
      session,
      versionId,
      (version) => version.definition.originalXml,
    );
  }

  startDataSchema(session: Session, versionId: string) {
    return this.readVersion(session, versionId, startSchemaFor);
  }

  archive(session: Session, versionId: string, archived: boolean) {
    return this.asModelManager(session, (tx, actor) =>
      setArchived(tx, versionId, archived, actor),
    );
  }

  capabilities(session: Session) {
    const { availableCapabilities } = this.runtime.modelRegistry;
    return this.forActor(session, () =>
      capabilityReport(availableCapabilities),
    );
  }
}
