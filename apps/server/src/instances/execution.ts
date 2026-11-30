import { randomUUID } from "node:crypto";
import type { BpmnCapability, BpmnScope } from "@getriebe/bpmn";
import { noneStartScope } from "@getriebe/bpmn";
import {
  decodeProcessData,
  type MessageType,
  type ProcessData,
  ValueError,
} from "@getriebe/process-values";
import {
  EXPRESSION_SCRIPT_FORMAT,
  JAVASCRIPT_SCRIPT_FORMAT,
  type ScriptEvaluator,
  splitCalledElementId,
  Workflow,
  type WorkflowActivity,
  type WorkflowAdvance,
  type WorkflowCallExecution,
  type WorkflowFailure,
  type WorkflowModeledError,
  type WorkflowNode,
  type WorkflowScope,
  WorkflowTimeError,
} from "@getriebe/workflow";
import { Clock, Context, Data, Effect } from "effect";
import {
  closeExpiredExchanges,
  MessageDispatchRejected,
  openDispatch,
  prepareBufferedReply,
  selectMessageTimeout,
} from "../messages/dispatch.ts";
import {
  boundVersion,
  executionElement,
  loadBoundVersions,
} from "../models/calls.ts";
import { type StoredModelVersion, startFields } from "../models/versions.ts";
import type {
  StorageFailure,
  StorageTransaction,
} from "../persistence/transactions.ts";
import {
  openServiceTask,
  withdrawServiceActivity,
} from "../services/repository.ts";
import { prepareUserTask } from "../worklist/activation.ts";
import {
  getTask,
  recordEvent,
  type TaskEvent,
} from "../worklist/repository.ts";
import { clearAssignmentIssue } from "./assignment-issues.ts";
import { applyResult, canonicalData, subProcessPath } from "./data.ts";
import { completionConditionProblemType } from "./issue-view.ts";
import type {
  CallEvent,
  InstanceIssue,
  ModeledErrorEvent,
  ProcessInstance,
  SubProcessPath,
} from "./repository.ts";

function compileScope(
  version: StoredModelVersion,
  scope: BpmnScope,
  versions: ReadonlyMap<string, StoredModelVersion>,
): WorkflowScope {
  const byId = new Map(scope.nodes.map((node) => [node.id, node]));
  const raceTimers = new Map<string, string>();
  const raceTimerFlows = new Set<string>();
  for (const gateway of scope.nodes) {
    if (gateway.kind !== "eventBasedGateway") continue;
    const outgoing = scope.flows.filter(({ source }) => source === gateway.id);
    const timer = outgoing.find(
      ({ target }) => byId.get(target)?.kind === "intermediateTimer",
    );
    const catcher = outgoing.find(
      ({ target }) => byId.get(target)?.kind === "messageCatch",
    );
    if (!timer || !catcher)
      throw new TypeError("Published Event-Based Gateway is missing a target");
    raceTimers.set(timer.target, catcher.target);
    raceTimerFlows.add(timer.id);
  }
  const nodes = scope.nodes.map((node): WorkflowNode => {
    if (node.kind === "subProcess")
      return {
        id: node.id,
        kind: node.kind,
        scope: compileScope(version, node.scope, versions),
      };
    if (node.kind === "callActivity") {
      const target = boundVersion(versions, version, node.id);
      const ports = target.definition.processInterface;
      if (ports === undefined)
        throw new TypeError("Called process has no I/O specification");
      return {
        id: node.id,
        kind: node.kind,
        target: {
          id: target.id,
          ...compileScope(target, noneStartScope(target.definition), versions),
        },
        inputs: node.inputs.map(({ name, kind, source }) => {
          const port = ports.inputs.find((port) => port.name === name);
          if (port === undefined)
            throw new TypeError("Bound process input is missing");
          return { source, kind, target: port.id };
        }),
        outputs: node.outputs.map(({ name, kind, target }) => {
          const port = ports.outputs.find((port) => port.name === name);
          if (port === undefined)
            throw new TypeError("Bound process output is missing");
          return { source: port.id, kind, target };
        }),
      };
    }
    if (node.kind === "businessRuleTask") {
      return {
        id: node.id,
        kind: node.kind,
        decision: {
          tableId: node.decision.id,
          inputField: node.inputs[0].source,
          outputField: node.outputs[0].target,
          rules: node.decision.rules,
        },
      };
    }
    if (node.kind === "eventBasedGateway") return { id: node.id, kind: "step" };
    if (node.kind === "intermediateTimer") {
      const attachedTo = raceTimers.get(node.id);
      if (attachedTo !== undefined)
        return {
          id: node.id,
          kind: "boundaryTimer",
          attachedTo,
          durationMs: node.durationMs,
        };
    }
    if (node.kind === "sendTask")
      return {
        id: node.id,
        kind: node.kind,
        requiredInputs: node.inputs
          .filter(({ name }) => node.message.fields[name]?.required)
          .map(({ source }) => source),
      };
    if (node.kind === "messageCatch") return { id: node.id, kind: node.kind };
    if (node.kind === "userTask" || node.kind === "serviceTask") {
      return {
        id: node.id,
        kind: node.kind,
        requiredInputs: node.inputs.map(({ source }) => source),
        ...(node.kind !== "serviceTask" || node.operation === undefined
          ? {}
          : { errorCodes: node.operation.errorCodes }),
        ...(node.loop === undefined ? {} : { loop: node.loop }),
        ...(node.kind === "userTask" && node.multiInstance !== undefined
          ? {
              multiInstance: {
                inputField: node.multiInstance.inputCollection.source,
                outputField: node.multiInstance.outputCollection.target,
                ...(node.multiInstance.sequential ? { sequential: true } : {}),
                ...(node.multiInstance.completionCondition === undefined
                  ? {}
                  : {
                      completionCondition: {
                        ...node.multiInstance.completionCondition,
                        outputItem: node.multiInstance.outputItem,
                      },
                    }),
                ...(node.multiInstance.resourceId === undefined
                  ? { roleByItem: node.multiInstance.roleByItem }
                  : { resourceId: node.multiInstance.resourceId }),
              },
            }
          : {}),
      };
    }
    return node;
  });
  return {
    nodes,
    flows: scope.flows.filter(({ id }) => !raceTimerFlows.has(id)),
    ...(Object.keys(scope.fields).length === 0 ? {} : { fields: scope.fields }),
  };
}

function disabledScriptEvaluator(format: string): ScriptEvaluator {
  return {
    format,
    compile: () => () => {
      throw new Error(`Script Task format ${format} is disabled`);
    },
  };
}

const disabledJavaScript = disabledScriptEvaluator(JAVASCRIPT_SCRIPT_FORMAT);
const disabledExpression = disabledScriptEvaluator(EXPRESSION_SCRIPT_FORMAT);
const defaultScriptEvaluators = [disabledJavaScript];

export const ScriptTaskEvaluators = Context.Reference<
  readonly ScriptEvaluator[]
>("getriebe/server/ScriptTaskEvaluators", {
  defaultValue: () => defaultScriptEvaluators,
});

export function configuredScriptEvaluators(
  capabilities: ReadonlySet<BpmnCapability>,
  javascriptEvaluator: ScriptEvaluator | undefined,
): readonly ScriptEvaluator[] {
  return [
    javascriptEvaluator ?? disabledJavaScript,
    ...(capabilities.has("script-task-expression") ? [] : [disabledExpression]),
  ];
}

export function compileVersion(
  version: StoredModelVersion,
  scriptEvaluators: readonly ScriptEvaluator[] = defaultScriptEvaluators,
  versions: ReadonlyMap<string, StoredModelVersion> = new Map(),
): Workflow {
  const { id, definition } = version;
  return new Workflow(
    {
      ...compileScope(version, definition, versions),
      id,
      fields: definition.fields,
    },
    { scriptEvaluators },
  );
}

export const loadModelExecution = Effect.fn("Instances.loadModelExecution")(
  function* (tx: StorageTransaction, version: StoredModelVersion) {
    const versions = yield* loadBoundVersions(tx, [version]);
    const workflow = compileVersion(
      version,
      yield* ScriptTaskEvaluators,
      versions,
    );
    return {
      workflow,
      findElement: (id: string) => executionElement(versions, version, id),
    };
  },
);

export class InvalidStartData extends Data.TaggedError("InvalidStartData")<{
  readonly reason?: string;
  readonly elementId?: string;
}> {}

export class DeadlineOutOfRange extends Data.TaggedError(
  "DeadlineOutOfRange",
) {}

function dataFor(version: StoredModelVersion, values: unknown): ProcessData {
  try {
    return decodeProcessData(startFields(version), values);
  } catch (error) {
    if (error instanceof ValueError) throw new InvalidStartData({});
    throw error;
  }
}

export function initializeInstance(
  version: StoredModelVersion,
  startedBy: string,
  startData: unknown,
  createdAt = new Date().toISOString(),
  workflow = compileVersion(version),
  message?: MessageType,
): ProcessInstance {
  const start =
    message === undefined
      ? { instance: workflow.start(), data: dataFor(version, startData) }
      : workflow.startMessage(message, startData);
  const data = canonicalData(start.data);
  return {
    id: randomUUID(),
    modelId: version.modelId,
    versionId: version.id,
    startedBy,
    createdAt,
    updatedAt: createdAt,
    data,
    dataVersion: 0,
    ...(version.definition.requiredCapabilities.some(
      (capability) =>
        capability === "embedded-subprocess" ||
        capability === "service-operation",
    ) || version.boundCalls !== undefined
      ? { fieldVersions: {} }
      : {}),
    issues: [],
    status: "active",
    workflowSnapshot: start.instance.snapshot(),
  };
}

function executionIssue(
  failure: WorkflowFailure,
  lastOccurredAt: string,
): InstanceIssue {
  const type = `https://tokenjanitor.github.io/getriebe/problems/${failure.code}`;
  switch (failure.code) {
    case "unhandled-bpmn-error":
      return {
        type,
        title: "Unhandled BPMN Error",
        detail: failure.errorCode,
        lastOccurredAt,
        bpmnElementId:
          splitCalledElementId(failure.nodeId)?.elementId ?? failure.nodeId,
      };
    case "deadlock":
      return { type, title: "Workflow is blocked", lastOccurredAt };
    case "firing-rejected":
      return {
        type,
        title: "Workflow transition was not applied",
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "no-matching-route":
      return {
        type,
        title: "No exclusive branch matched",
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "condition-error":
      return {
        type,
        title: "Condition evaluation failed",
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "script-task-error":
      return {
        type,
        title: "Script evaluation failed",
        detail: failure.message,
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "invalid-call-input":
    case "invalid-call-output":
      return {
        type,
        title:
          failure.code === "invalid-call-input"
            ? "Invalid Call Activity input"
            : "Invalid Call Activity output",
        detail: failure.message,
        lastOccurredAt,
        bpmnElementId:
          splitCalledElementId(failure.nodeId)?.elementId ?? failure.nodeId,
      };
    case "invalid-decision-input":
      return {
        type,
        title: "Decision evaluation failed",
        detail: failure.message,
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
    case "invalid-multi-instance-input":
      return {
        type,
        title: "Invalid input for a parallel Multi-Instance User Task",
        detail: failure.message,
        lastOccurredAt,
        bpmnElementId: failure.nodeId,
      };
  }
}

type TaskWithdrawalCause = Pick<
  TaskEvent,
  | "boundaryEventId"
  | "dueAt"
  | "errorEventId"
  | "terminateEventId"
  | "reason"
  | "triggerActivityId"
>;

export const withdrawUserTask = Effect.fn("Instances.withdrawUserTask")(
  function* (
    tx: StorageTransaction,
    instanceId: string,
    activity: WorkflowActivity,
    cause: TaskWithdrawalCause,
    at: string,
  ) {
    const id = yield* tx.get(
      "user-task-activations",
      `${instanceId}:${activity.id}`,
    );
    if (id === undefined) return;
    if (typeof id !== "string")
      throw new TypeError("Invalid User Task activation index");
    const task = yield* getTask(tx, id);
    if (task === undefined)
      throw new TypeError("Missing User Task for activation");
    if (task.state !== "open") return;
    const attempt = task.attempts.find(({ state }) => state === "current");
    const { conflictedAttemptId: _old, ...withdrawn } = task;
    yield* recordEvent(
      tx,
      {
        ...withdrawn,
        state: "withdrawn",
        attempts: task.attempts.map((previous) =>
          previous.state === "current"
            ? { ...previous, state: "withdrawn" }
            : previous,
        ),
      },
      {
        event: "withdrawn",
        origin: "system",
        taskId: id,
        activityId: activity.id,
        ...cause,
        ...(attempt === undefined ? {} : { attemptId: attempt.id }),
      },
      at,
    );
    if (
      (activity.dueAt !== undefined || activity.reminderAt !== undefined) &&
      tx.timers !== undefined
    )
      yield* tx.timers.remove(instanceId, activity.id);
    yield* clearAssignmentIssue(tx, instanceId, { kind: "user-task", id });
  },
);

const withdrawScopeWork = Effect.fn("Instances.withdrawScopeWork")(function* (
  tx: StorageTransaction,
  instanceId: string,
  termination: NonNullable<WorkflowAdvance["termination"]>,
  at: string,
  faultingActivityId?: string,
) {
  const {
    eventId,
    boundaryDueAt,
    errorThrowNodeId,
    withdrawnTimers,
    withdrawnScopeTimers,
    withdrawnActivities,
  } = termination;
  const bpmnEventId = splitCalledElementId(eventId)?.elementId ?? eventId;
  const cause =
    errorThrowNodeId !== undefined
      ? {
          errorEventId:
            splitCalledElementId(errorThrowNodeId)?.elementId ??
            errorThrowNodeId,
          ...(errorThrowNodeId === eventId
            ? {}
            : { boundaryEventId: bpmnEventId }),
        }
      : boundaryDueAt === undefined
        ? { terminateEventId: bpmnEventId }
        : {
            boundaryEventId: bpmnEventId,
            dueAt: new Date(boundaryDueAt).toISOString(),
          };
  for (const timer of [...withdrawnTimers, ...withdrawnScopeTimers]) {
    if (tx.timers === undefined)
      throw new TypeError("Workflow timer requires a timer table");
    yield* tx.timers.removeWorkflow(instanceId, timer.activityId);
    yield* clearAssignmentIssue(tx, instanceId, {
      kind: "workflow-timer",
      id: timer.activityId,
    });
  }
  for (const activity of withdrawnActivities) {
    if (activity.id === faultingActivityId) continue;
    if (activity.kind === "serviceTask") {
      const id = yield* withdrawServiceActivity(
        tx,
        instanceId,
        activity.id,
        cause,
        at,
      );
      if (id !== undefined)
        yield* clearAssignmentIssue(tx, instanceId, {
          kind: "service-task",
          id,
        });
      continue;
    }
    yield* withdrawUserTask(tx, instanceId, activity, cause, at);
  }
});

export const driveInstance = Effect.fn("Instances.drive")(function* (
  tx: StorageTransaction,
  record: ProcessInstance,
  version: StoredModelVersion,
  initialTermination?: NonNullable<WorkflowAdvance["termination"]>,
  timedOutMessage?: WorkflowActivity,
  initialServiceFault?: {
    readonly error: WorkflowModeledError;
    readonly activityId: string;
    readonly executionId: string;
    readonly attemptId: string;
    readonly scopePath: SubProcessPath | undefined;
  },
) {
  if (record.versionId !== version.id || record.modelId !== version.modelId) {
    throw new TypeError(
      "Stored process instance must use the model version that started it",
    );
  }

  const { workflow, findElement } = yield* loadModelExecution(tx, version);
  let current = record;
  let data = decodeProcessData(version.definition.fields, current.data);
  const now = yield* Clock.currentTimeMillis;
  let instance = workflow.restore(record.workflowSnapshot);
  const initialScopeTimers = instance.scopeTimers;
  const terminations =
    initialTermination === undefined ? [] : [initialTermination];
  const callHistory = [...(record.callHistory ?? [])];
  const modeledErrors: ModeledErrorEvent[] = [...(record.modeledErrors ?? [])];
  const preparedReplies = new Map<
    string,
    Effect.Effect<void, StorageFailure>
  >();
  const at = new Date(now).toISOString();
  function recordCall(event: CallEvent["event"], call: WorkflowCallExecution) {
    const { node, version: caller } = findElement(call.nodeId);
    if (node?.kind !== "callActivity")
      throw new TypeError("Missing Call Activity for history");
    callHistory.push({
      event,
      at,
      executionId: call.executionId,
      bpmnElementId: node.id,
      callerVersionId: caller.id,
      targetVersionId: call.targetVersionId,
      ...(call.scopeExecutionId === undefined
        ? {}
        : { parentExecutionId: call.scopeExecutionId }),
    });
  }
  function recordError(
    event: WorkflowModeledError,
    scopePath: SubProcessPath | undefined,
    service?: { readonly executionId: string; readonly attemptId: string },
  ) {
    const {
      throwNodeId,
      errorCode,
      handlerNodeId,
      handlerExecutionId,
      handlerActivityId,
    } = event;
    const source = findElement(throwNodeId);
    if (
      source.node?.kind !== (service === undefined ? "errorEnd" : "serviceTask")
    )
      throw new TypeError("Missing BPMN Error source for history");
    const catcher =
      handlerNodeId === undefined ? undefined : findElement(handlerNodeId);
    if (
      catcher !== undefined &&
      (catcher.node?.kind !== "boundaryError" ||
        (handlerExecutionId === undefined && handlerActivityId === undefined))
    )
      throw new TypeError("Missing Error Boundary Event for history");
    modeledErrors.push({
      at,
      errorCode,
      source: {
        bpmnElementId: source.node.id,
        versionId: source.version.id,
        ...(service === undefined
          ? {}
          : {
              serviceExecutionId: service.executionId,
              serviceAttemptId: service.attemptId,
            }),
      },
      ...(scopePath === undefined ? {} : { scopePath }),
      ...(catcher?.node === undefined
        ? {}
        : {
            handler: {
              bpmnElementId: catcher.node.id,
              versionId: catcher.version.id,
              ...(handlerExecutionId === undefined
                ? {}
                : { callExecutionId: handlerExecutionId }),
              ...(handlerActivityId === undefined
                ? {}
                : { serviceActivityId: handlerActivityId }),
            },
          }),
    });
  }
  if (initialServiceFault !== undefined)
    recordError(
      initialServiceFault.error,
      initialServiceFault.scopePath,
      initialServiceFault,
    );
  for (const call of initialTermination?.withdrawnCalls ?? [])
    recordCall("withdrawn", call);
  while (instance.status === "running") {
    let consumed = false;
    for (const activity of instance.activities) {
      if (activity.kind !== "messageCatch") continue;
      const { node } = findElement(activity.nodeId);
      if (node?.kind !== "messageCatch")
        throw new TypeError("Published Message Catch Event is missing");
      const received = yield* prepareBufferedReply(
        tx,
        current,
        workflow,
        instance,
        activity,
        node,
        preparedReplies,
      );
      if (received === undefined) continue;
      preparedReplies.set(received.dispatchId, received.persist);
      current = received.progressed;
      instance = workflow.restore(current.workflowSnapshot);
      data = decodeProcessData(version.definition.fields, current.data);
      consumed = true;
      break;
    }
    if (consumed) continue;
    const next = yield* Effect.try({
      try: () => workflow.advance(instance, data, { now }),
      catch: (cause) => {
        if (cause instanceof WorkflowTimeError) return new DeadlineOutOfRange();
        throw cause;
      },
    });
    if (next.instance === instance) break;
    if (next.modeledError !== undefined)
      recordError(
        next.modeledError,
        subProcessPath(instance, next.modeledError.scopeExecutionId),
      );
    instance = next.instance;
    if (next.termination !== undefined) {
      terminations.push(next.termination);
      for (const call of next.termination.withdrawnCalls ?? [])
        recordCall("withdrawn", call);
    }
    if (next.callStarted !== undefined) recordCall("started", next.callStarted);
    const automatic = next.script ?? next.decision;
    if (automatic !== undefined) {
      const { nodeId, scopeExecutionId } = automatic;
      const { node } = findElement(nodeId);
      if (node?.kind !== "scriptTask" && node?.kind !== "businessRuleTask")
        throw new TypeError(
          "Automatic task execution does not match the published model",
        );
      const [port] = node.outputs;
      const value = next.dataUpdates?.[port.target];
      if (value?.kind !== port.kind)
        throw new TypeError(
          "Automatic task did not produce the declared output type",
        );
      current = applyResult(
        current,
        node.outputs,
        canonicalData({ [port.name]: value }),
        workflow,
        instance,
        scopeExecutionId,
      );
      instance = workflow.restore(current.workflowSnapshot);
      data = decodeProcessData(version.definition.fields, current.data);
    }
    if (next.callReturn !== undefined) {
      recordCall("returned", next.callReturn);
      const { node } = findElement(next.callReturn.nodeId);
      if (node?.kind !== "callActivity")
        throw new TypeError("Missing Call Activity for return");
      const updates = canonicalData(next.dataUpdates ?? {});
      const result = Object.fromEntries(
        node.outputs.map(({ name, target }) => {
          const value = Object.hasOwn(updates, target)
            ? updates[target]
            : undefined;
          if (value === undefined)
            throw new TypeError("Missing validated Call Activity output");
          return [name, value];
        }),
      );
      current = applyResult(
        current,
        node.outputs,
        result,
        workflow,
        instance,
        next.callReturn.scopeExecutionId,
      );
      instance = workflow.restore(current.workflowSnapshot);
      data = decodeProcessData(version.definition.fields, current.data);
    }
    if (next.decision !== undefined) {
      const { executionId, nodeId, ruleId, tableId, scopeExecutionId } =
        next.decision;
      const path = subProcessPath(instance, scopeExecutionId);
      current = {
        ...current,
        decisionHistory: [
          ...(current.decisionHistory ?? []),
          {
            executionId,
            bpmnElementId: splitCalledElementId(nodeId)?.elementId ?? nodeId,
            decisionTableId: tableId,
            ruleId,
            at: new Date(now).toISOString(),
            ...(path === undefined ? {} : { scopePath: path }),
          },
        ],
      };
    }
  }
  const userTasks = new Map<
    string,
    Effect.Success<ReturnType<typeof prepareUserTask>>
  >();
  for (const activity of instance.activities) {
    if (activity.kind === "userTask") {
      const activate = yield* prepareUserTask(
        tx,
        current,
        findElement(activity.nodeId).version,
        instance,
        activity,
      );
      userTasks.set(activity.id, activate);
    }
  }
  // Callers can commit an assignment diagnostic after preparation fails.
  // Persist receipts, dispatch resolutions and timer changes only after every
  // new User Task has a valid recipient.
  for (const persist of preparedReplies.values()) yield* persist;
  for (const termination of terminations)
    yield* withdrawScopeWork(
      tx,
      current.id,
      termination,
      at,
      initialServiceFault?.activityId,
    );
  if (timedOutMessage !== undefined)
    yield* selectMessageTimeout(tx, current.id, timedOutMessage, at);
  const activeScopes = new Set(
    instance.scopeTimers.map(({ activityId }) => activityId),
  );
  for (const timer of initialScopeTimers) {
    if (activeScopes.has(timer.activityId)) continue;
    yield* tx.timers?.removeWorkflow(current.id, timer.activityId) ??
      Effect.void;
    yield* clearAssignmentIssue(tx, current.id, {
      kind: "workflow-timer",
      id: timer.activityId,
    });
  }
  for (const timer of [
    ...instance.intermediateTimers,
    ...instance.scopeTimers,
  ]) {
    if (tx.timers === undefined)
      throw new TypeError("Workflow timer requires a timer table");
    yield* tx.timers.ensureWorkflow({
      ...timer,
      instanceId: current.id,
      kind: "workflow",
    });
  }
  for (const activity of instance.activities) {
    if (activity.kind === "userTask") {
      const activate = userTasks.get(activity.id);
      if (activate !== undefined) yield* activate;
    } else if (activity.kind === "serviceTask")
      yield* openServiceTask(
        tx,
        current,
        findElement(activity.nodeId).version,
        instance,
        activity,
      );
  }

  const completionIssues: InstanceIssue[] = [];
  for (const issue of current.issues) {
    if (
      issue.type !== completionConditionProblemType ||
      issue.taskId === undefined
    )
      continue;
    const task = yield* getTask(tx, issue.taskId);
    if (task !== undefined && userTasks.has(task.activityId))
      completionIssues.push(issue);
  }
  const dispatchIssues: InstanceIssue[] = [];
  for (const activity of instance.activities) {
    if (activity.kind !== "sendTask") continue;
    const { node, version: definingVersion } = findElement(activity.nodeId);
    if (node?.kind !== "sendTask")
      throw new TypeError("Published Send Task is missing");
    const outcome = yield* openDispatch(
      tx,
      current,
      definingVersion,
      instance,
      activity,
      node,
    ).pipe(
      Effect.catchTag("MessageDispatchRejected", (failure) =>
        Effect.succeed(failure),
      ),
    );
    if (outcome instanceof MessageDispatchRejected)
      dispatchIssues.push({
        type: `https://tokenjanitor.github.io/getriebe/problems/${outcome.kind}`,
        title: "Send Task could not open its message dispatch",
        bpmnElementId: outcome.nodeId,
        lastOccurredAt: at,
      });
  }

  if (
    version.definition.requiredCapabilities.includes("correlated-messages") ||
    version.boundCalls?.effectiveCapabilities.includes("correlated-messages")
  )
    yield* closeExpiredExchanges(tx, current.id, instance, at);
  const updatedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const scopedVersions = new Set(instance.scopeExecutions.map(({ id }) => id));
  const fieldVersions = current.fieldVersions;
  return {
    ...current,
    updatedAt,
    ...(callHistory.length === 0 ? {} : { callHistory }),
    ...(modeledErrors.length === 0 ? {} : { modeledErrors }),
    ...(fieldVersions === undefined
      ? {}
      : {
          fieldVersions: Object.fromEntries(
            Object.entries(fieldVersions).filter(([key]) => {
              const separator = key.indexOf("/");
              return (
                separator === -1 || scopedVersions.has(key.slice(0, separator))
              );
            }),
          ),
        }),
    status:
      instance.failure?.code === "unhandled-bpmn-error"
        ? "failed"
        : instance.status === "completed"
          ? "completed"
          : "active",
    workflowSnapshot: instance.snapshot(),
    issues: [
      ...completionIssues,
      ...dispatchIssues,
      ...(instance.failure === undefined
        ? []
        : [executionIssue(instance.failure, updatedAt)]),
    ],
  } satisfies ProcessInstance;
});
