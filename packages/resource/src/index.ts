export interface Person {
  readonly id: string;
  readonly displayName: string;
}

export interface TaskActor extends Person {
  readonly roles: readonly string[];
  readonly administrator: boolean;
}

export interface TaskAssignment {
  readonly roleKey?: string;
  readonly recipientId?: string;
  readonly state: "open" | "completed" | "withdrawn";
  readonly assignee?: Person;
}

export type TaskAction = "claim" | "release" | "complete";
export type AssignmentErrorCode =
  | "forbidden"
  | "task-not-open"
  | "task-withdrawn"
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

export function isEligible(task: TaskAssignment, actor: TaskActor): boolean {
  if (task.roleKey === undefined && task.recipientId === undefined)
    return false;
  return (
    (task.roleKey === undefined || actor.roles.includes(task.roleKey)) &&
    (task.recipientId === undefined || task.recipientId === actor.id)
  );
}

export function seesWorkItem(task: TaskAssignment, actor: TaskActor): boolean {
  return task.state === "open" && isEligible(task, actor);
}

export function availableActions(
  task: TaskAssignment,
  actor: TaskActor,
): readonly TaskAction[] {
  if (task.state !== "open") return [];
  const eligible = isEligible(task, actor);
  const owns = task.assignee?.id === actor.id;
  if (task.assignee === undefined)
    return eligible && task.recipientId === undefined ? ["claim"] : [];
  const actions: TaskAction[] = [];
  if (task.recipientId === undefined && (owns || actor.administrator))
    actions.push("release");
  if (owns && eligible) actions.push("complete");
  return actions;
}

export function assertCanAct(
  task: TaskAssignment,
  actor: TaskActor,
  action: TaskAction,
): void {
  if (task.state === "withdrawn")
    throw new AssignmentError(
      "task-withdrawn",
      "Task was withdrawn at its deadline",
    );
  if (task.state !== "open")
    throw new AssignmentError("task-not-open", "Task is no longer open");
  const eligible = isEligible(task, actor);
  if (action === "claim") {
    if (task.recipientId !== undefined)
      throw new AssignmentError(
        "forbidden",
        "Personal tasks cannot be claimed",
      );
    if (!eligible)
      throw new AssignmentError("forbidden", "Task eligibility required");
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
  if (task.recipientId !== undefined)
    throw new AssignmentError("forbidden", "Personal tasks cannot be released");
  if (task.assignee === undefined)
    throw new AssignmentError("task-not-assigned", "Task has no assignment");
  if (task.assignee.id !== actor.id && !actor.administrator) {
    throw new AssignmentError(
      "forbidden",
      "Only the assignee or an administrator can release a task",
    );
  }
}
