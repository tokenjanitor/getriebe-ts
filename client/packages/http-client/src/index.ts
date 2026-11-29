export interface SubProcessExecution {
  readonly id: string;
  readonly bpmnElementId: string;
  readonly targetVersionId?: string;
}

export interface TaskSummary {
  readonly id: string;
  readonly instanceId: string;
  readonly modelId: string;
  readonly versionId: string;
  readonly bpmnElementId: string;
  readonly state: string;
  readonly createdAt: string;
  readonly dueAt?: string;
  readonly scopePath?: readonly SubProcessExecution[];
  readonly multiInstance?: {
    readonly roundId: string;
    readonly index: number;
    readonly item: string;
  };
  readonly actions: readonly string[];
  readonly assignee?: { readonly id: string; readonly displayName?: string };
  readonly role?: { readonly key: string; readonly name?: string };
}

export interface TaskPage {
  readonly items: readonly TaskSummary[];
  readonly nextCursor?: string;
}

export interface WorklistQuery {
  readonly cursor?: string;
  readonly limit?: number;
  readonly roleKey?: string;
  readonly instanceId?: string;
}

export type FailureKind =
  | "unauthenticated"
  | "forbidden"
  | "conflict"
  | "http"
  | "invalid-response";

export class GetriebeError extends Error {
  readonly kind: FailureKind;
  readonly status: number | undefined;
  readonly problemType: string | undefined;
  constructor(
    kind: FailureKind,
    message: string,
    status?: number,
    problemType?: string,
  ) {
    super(message);
    this.name = "GetriebeError";
    this.kind = kind;
    this.status = status;
    this.problemType = problemType;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readScopePath(
  value: unknown,
): readonly SubProcessExecution[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0)
    throw new GetriebeError(
      "invalid-response",
      "Invalid Sub-Process execution path",
    );
  return value.map((entry: unknown) => {
    if (
      !record(entry) ||
      typeof entry.id !== "string" ||
      entry.id.length === 0 ||
      typeof entry.bpmnElementId !== "string" ||
      entry.bpmnElementId.length === 0 ||
      (entry.targetVersionId !== undefined &&
        (typeof entry.targetVersionId !== "string" ||
          entry.targetVersionId.length === 0))
    )
      throw new GetriebeError(
        "invalid-response",
        "Invalid Sub-Process execution path",
      );
    return {
      id: entry.id,
      bpmnElementId: entry.bpmnElementId,
      ...(entry.targetVersionId === undefined
        ? {}
        : { targetVersionId: entry.targetVersionId }),
    };
  });
}

function task(value: unknown): TaskSummary {
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    typeof value.instanceId !== "string" ||
    typeof value.modelId !== "string" ||
    typeof value.versionId !== "string" ||
    typeof value.bpmnElementId !== "string" ||
    typeof value.state !== "string" ||
    typeof value.createdAt !== "string" ||
    !Array.isArray(value.actions) ||
    !value.actions.every((v: unknown) => typeof v === "string")
  )
    throw new GetriebeError("invalid-response", "Invalid task response");
  const dueAt = value.dueAt;
  const scopePath = readScopePath(value.scopePath);
  if (
    dueAt !== undefined &&
    (typeof dueAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(dueAt) ||
      !Number.isFinite(Date.parse(dueAt)) ||
      new Date(dueAt).toISOString() !== dueAt)
  )
    throw new GetriebeError("invalid-response", "Invalid task due time");
  let multiInstance: TaskSummary["multiInstance"];
  if (value.multiInstance !== undefined) {
    const member = value.multiInstance;
    if (
      !record(member) ||
      typeof member.roundId !== "string" ||
      member.roundId.length === 0 ||
      typeof member.index !== "number" ||
      !Number.isSafeInteger(member.index) ||
      member.index < 0 ||
      typeof member.item !== "string"
    )
      throw new GetriebeError(
        "invalid-response",
        "Invalid task round metadata",
      );
    multiInstance = {
      roundId: member.roundId,
      index: member.index,
      item: member.item,
    };
  }
  let assignee: TaskSummary["assignee"];
  if (value.assignee !== undefined) {
    if (
      !record(value.assignee) ||
      typeof value.assignee.id !== "string" ||
      (value.assignee.displayName !== undefined &&
        typeof value.assignee.displayName !== "string")
    )
      throw new GetriebeError("invalid-response", "Invalid task assignee");
    assignee = {
      id: value.assignee.id,
      ...(typeof value.assignee.displayName === "string"
        ? { displayName: value.assignee.displayName }
        : {}),
    };
  }
  let role: TaskSummary["role"];
  if (value.role !== undefined) {
    if (
      !record(value.role) ||
      typeof value.role.key !== "string" ||
      (value.role.name !== undefined && typeof value.role.name !== "string")
    )
      throw new GetriebeError("invalid-response", "Invalid task role");
    role = {
      key: value.role.key,
      ...(typeof value.role.name === "string" ? { name: value.role.name } : {}),
    };
  }
  return {
    id: value.id,
    instanceId: value.instanceId,
    modelId: value.modelId,
    versionId: value.versionId,
    bpmnElementId: value.bpmnElementId,
    state: value.state,
    createdAt: value.createdAt,
    ...(dueAt === undefined ? {} : { dueAt }),
    ...(scopePath === undefined ? {} : { scopePath }),
    ...(multiInstance === undefined ? {} : { multiInstance }),
    actions: value.actions,
    ...(assignee === undefined ? {} : { assignee }),
    ...(role === undefined ? {} : { role }),
  };
}

function profile(value: unknown): boolean {
  return (
    record(value) &&
    record(value.user) &&
    typeof value.user.id === "string" &&
    typeof value.user.username === "string" &&
    typeof value.user.displayName === "string" &&
    Array.isArray(value.roles) &&
    value.roles.every((role: unknown) => typeof role === "string") &&
    Array.isArray(value.permissions) &&
    value.permissions.every(
      (permission: unknown) =>
        permission === "admin" ||
        permission === "model_manage" ||
        permission === "process_start",
    )
  );
}

export interface GetriebeClient {
  login(username: string, password: string): Promise<void>;
  logout(): Promise<void>;
  worklist(query?: WorklistQuery): Promise<TaskPage>;
  claim(taskId: string): Promise<TaskSummary>;
  release(taskId: string): Promise<TaskSummary>;
}

/** Browser client for a Getriebe API routed through this page's origin. */
export function createGetriebeClient(
  options: { readonly fetch?: typeof fetch; readonly apiPath?: string } = {},
): GetriebeClient {
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const base = options.apiPath ?? "/api/v1";
  if (
    !base.startsWith("/") ||
    base.startsWith("//") ||
    base.includes("\\") ||
    base.includes("?") ||
    base.includes("#") ||
    [...base].some(
      (character) =>
        character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127,
    )
  )
    throw new TypeError("apiPath must be a same-origin absolute path");
  const path = base.replace(/\/$/, "");
  async function request(
    endpoint: string,
    init: RequestInit = {},
    expectedStatus?: number,
  ): Promise<unknown> {
    const target = `${path}${endpoint}`;
    const url =
      typeof globalThis.location === "undefined"
        ? target
        : new URL(target, globalThis.location.origin).href;
    const response = await fetcher(url, {
      ...init,
      mode: "same-origin",
      credentials: "same-origin",
    });
    if (!response.ok) {
      let problem: unknown;
      try {
        problem = await response.json();
      } catch {
        problem = undefined;
      }
      const kind =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403
            ? "forbidden"
            : response.status === 409
              ? "conflict"
              : "http";
      const type =
        record(problem) && typeof problem.type === "string"
          ? problem.type
          : undefined;
      throw new GetriebeError(
        kind,
        `Getriebe request failed (${response.status})`,
        response.status,
        type,
      );
    }
    if (expectedStatus !== undefined && response.status !== expectedStatus)
      throw new GetriebeError(
        "invalid-response",
        "Unexpected response status",
        response.status,
      );
    if (response.status === 204) return undefined;
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new GetriebeError("invalid-response", "Invalid JSON response");
    }
  }
  async function csrf(): Promise<string> {
    const value = await request("/session/csrf");
    if (!record(value) || typeof value.csrfToken !== "string")
      throw new GetriebeError("invalid-response", "Invalid CSRF response");
    return value.csrfToken;
  }
  async function post(
    endpoint: string,
    body?: unknown,
    expectedStatus?: number,
  ): Promise<unknown> {
    const token = await csrf();
    return request(
      endpoint,
      {
        method: "POST",
        headers: {
          "X-CSRF-Token": token,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      expectedStatus,
    );
  }
  return {
    async login(username, password) {
      const result = await post("/login", { username, password }, 200);
      if (!profile(result))
        throw new GetriebeError("invalid-response", "Invalid login profile");
    },
    async logout() {
      await post("/logout");
    },
    async worklist(query = {}) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query))
        if (value !== undefined) params.set(key, String(value));
      const suffix = params.size === 0 ? "" : `?${params}`;
      const value = await request(`/worklist${suffix}`);
      if (
        !record(value) ||
        !Array.isArray(value.items) ||
        (value.nextCursor !== undefined && typeof value.nextCursor !== "string")
      )
        throw new GetriebeError(
          "invalid-response",
          "Invalid worklist response",
        );
      return {
        items: value.items.map(task),
        ...(typeof value.nextCursor === "string"
          ? { nextCursor: value.nextCursor }
          : {}),
      };
    },
    async claim(taskId) {
      return task(await post(`/tasks/${encodeURIComponent(taskId)}/claim`));
    },
    async release(taskId) {
      return task(await post(`/tasks/${encodeURIComponent(taskId)}/release`));
    },
  };
}
