export interface Person {
  readonly id: string;
  readonly displayName: string;
}

export interface TaskActor extends Person {
  readonly roles: readonly string[];
  readonly administrator: boolean;
}

export interface TaskAssignment {
  readonly roleKey: string;
  readonly state: "open" | "completed";
  readonly assignee?: Person;
}

export type TaskAction = "claim" | "release" | "complete";
export type AssignmentErrorCode =
  | "forbidden"
  | "task-not-open"
  | "task-already-claimed"
  | "task-not-assigned";

export class AssignmentError extends Error {
  readonly code: AssignmentErrorCode;

  constructor(code: AssignmentErrorCode, message: string) {
    super(message);
    this.name = "AssignmentError";
    this.code = code;
  }
}

export function seesWorkItem(task: TaskAssignment, actor: TaskActor): boolean {
  return task.state === "open" && actor.roles.includes(task.roleKey);
}

export function availableActions(
  task: TaskAssignment,
  actor: TaskActor,
): readonly TaskAction[] {
  if (task.state !== "open") return [];
  const eligible = actor.roles.includes(task.roleKey);
  const owns = task.assignee?.id === actor.id;
  if (task.assignee === undefined) return eligible ? ["claim"] : [];
  const actions: TaskAction[] = [];
  if (owns || actor.administrator) actions.push("release");
  if (owns && eligible) actions.push("complete");
  return actions;
}

export function assertCanAct(
  task: TaskAssignment,
  actor: TaskActor,
  action: TaskAction,
): void {
  if (task.state !== "open")
    throw new AssignmentError("task-not-open", "Task is no longer open");
  const eligible = actor.roles.includes(task.roleKey);
  if (action === "claim") {
    if (!eligible)
      throw new AssignmentError("forbidden", "Eligible task role required");
    if (task.assignee !== undefined)
      throw new AssignmentError(
        "task-already-claimed",
        "Task is already claimed",
      );
    return;
  }
  if (action === "complete") {
    if (task.assignee?.id !== actor.id || !eligible) {
      throw new AssignmentError(
        "forbidden",
        "Task completion requires the current assignee and eligible role",
      );
    }
    return;
  }
  if (task.assignee === undefined)
    throw new AssignmentError("task-not-assigned", "Task has no assignment");
  if (task.assignee.id !== actor.id && !actor.administrator) {
    throw new AssignmentError(
      "forbidden",
      "Only the assignee or an administrator can release a task",
    );
  }
}
