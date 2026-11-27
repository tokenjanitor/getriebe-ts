export interface Problem {
  readonly id: string;
  readonly modelId: string;
  readonly instanceId: string;
  readonly versionId: string;
  readonly title: string;
  readonly bpmnElementId?: string;
  readonly lastOccurredAt?: string;
}

export interface ProblemPage {
  readonly items: readonly Problem[];
  readonly nextCursor?: string;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Server request failed (${status})`);
    this.status = status;
  }
}

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`/api/v1${path}`, {
    credentials: "same-origin",
    ...init,
  });
  if (!response.ok) throw new ApiError(response.status);
  return response.json() as Promise<unknown>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function problem(value: unknown): Problem {
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    typeof value.modelId !== "string" ||
    typeof value.instanceId !== "string" ||
    typeof value.versionId !== "string" ||
    typeof value.title !== "string" ||
    (value.bpmnElementId !== undefined &&
      typeof value.bpmnElementId !== "string") ||
    (value.lastOccurredAt !== undefined &&
      typeof value.lastOccurredAt !== "string")
  )
    throw new Error("Invalid problem response");
  return {
    id: value.id,
    modelId: value.modelId,
    instanceId: value.instanceId,
    versionId: value.versionId,
    title: value.title,
    ...(typeof value.bpmnElementId === "string"
      ? { bpmnElementId: value.bpmnElementId }
      : {}),
    ...(typeof value.lastOccurredAt === "string"
      ? { lastOccurredAt: value.lastOccurredAt }
      : {}),
  };
}

export async function problems(cursor?: string): Promise<ProblemPage> {
  const suffix =
    cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  const value = await request(`/admin/problems${suffix}`);
  if (
    !record(value) ||
    !Array.isArray(value.items) ||
    (value.nextCursor !== undefined && typeof value.nextCursor !== "string")
  )
    throw new Error("Invalid problems page");
  return {
    items: value.items.map(problem),
    ...(typeof value.nextCursor === "string"
      ? { nextCursor: value.nextCursor }
      : {}),
  };
}

export async function login(username: string, password: string): Promise<void> {
  const csrf = await request("/session/csrf");
  if (!record(csrf) || typeof csrf.csrfToken !== "string")
    throw new Error("Invalid session response");
  await request("/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf.csrfToken,
    },
    body: JSON.stringify({ username, password }),
  });
}

export async function logout(): Promise<void> {
  const csrf = await request("/session/csrf");
  if (!record(csrf) || typeof csrf.csrfToken !== "string")
    throw new Error("Invalid session response");
  const response = await fetch("/api/v1/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: { "X-CSRF-Token": csrf.csrfToken },
  });
  if (!response.ok) throw new ApiError(response.status);
}

export async function instance(instanceId: string): Promise<{
  readonly id: string;
  readonly status: string;
  readonly issues: readonly string[];
}> {
  const value = await request(`/instances/${encodeURIComponent(instanceId)}`);
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    typeof value.status !== "string" ||
    !Array.isArray(value.issues)
  )
    throw new Error("Invalid instance response");
  return {
    id: value.id,
    status: value.status,
    issues: value.issues.map((issue: unknown) =>
      record(issue) && typeof issue.title === "string"
        ? issue.title
        : "Process needs attention",
    ),
  };
}
