import type { BpmnNode } from "@getriebe/bpmn";
import type { InstanceData } from "../instances/repository.ts";
import type { TaskAttempt, UserTask } from "./repository.ts";

export function matchesRoundInputs(
  node: Extract<BpmnNode, { kind: "userTask" }>,
  task: UserTask,
  attempt: TaskAttempt,
  data: InstanceData,
): boolean {
  const collection = node.multiInstance?.inputCollection;
  if (collection === undefined) return false;
  const actual = data[collection.source];
  const frozen = task.roundInput;
  return (
    frozen !== undefined &&
    Array.isArray(actual) &&
    actual.length === frozen.length &&
    frozen.every((item, index) => item === actual[index]) &&
    node.inputs.every(
      ({ name, source }) =>
        name === collection.name ||
        (Object.hasOwn(data, source) &&
          Object.hasOwn(attempt.inputs, name) &&
          data[source] === attempt.inputs[name]),
    )
  );
}
