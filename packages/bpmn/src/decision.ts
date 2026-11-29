import {
  DecisionCoverageError,
  type DecisionRule,
  readDecisionInterval,
  readDecisionOutput,
  validateDecisionCoverage,
} from "@getriebe/expressions";
import type { BpmnDecisionTable } from "./model.js";
import type { ReadContext, readTaskData } from "./profile.js";
import {
  attr,
  checkIds,
  children,
  type Element,
  EXTENSION_NAMESPACE,
  error,
  named,
  parseDocument,
} from "./xml.js";

const DMN_NAMESPACE = "https://www.omg.org/spec/DMN/20191111/MODEL/";
const FEEL_NAMESPACE = "https://www.omg.org/spec/DMN/20191111/FEEL/";

function dmnChildren(parent: Element, name: string): Element[] {
  return children(parent).filter(
    (child) => child.namespaceURI === DMN_NAMESPACE && child.localName === name,
  );
}

function containsOnly(parent: Element, names: readonly string[]): boolean {
  return children(parent).every(
    (child) =>
      child.namespaceURI === DMN_NAMESPACE &&
      (child.localName === "description" ||
        names.includes(child.localName ?? "")),
  );
}

function single(parent: Element, name: string): Element | undefined {
  const entries = dmnChildren(parent, name);
  return entries.length === 1 ? entries[0] : undefined;
}

function feelText(element: Element): string | undefined {
  const language = attr(element, "expressionLanguage");
  const text = single(element, "text");
  if (
    (language === undefined || language === FEEL_NAMESPACE) &&
    containsOnly(element, ["text"]) &&
    text !== undefined &&
    children(text).length === 0
  )
    return text.textContent ?? "";
  return undefined;
}

export function readDecisionTable(
  task: Element,
  data: ReturnType<typeof readTaskData>,
  context: ReadContext,
): BpmnDecisionTable | undefined {
  const { issues } = context;
  const report = (message: string, ruleId?: string) =>
    error(
      issues,
      "invalid-decision-table",
      ruleId === undefined ? message : `Rule ${ruleId}: ${message}`,
      task,
    );
  const extensions = named(task, "extensionElements");
  const elements = extensions[0] ? children(extensions[0]) : [];
  const [payload] = elements;
  if (
    extensions.length !== 1 ||
    elements.length !== 1 ||
    payload?.namespaceURI !== EXTENSION_NAMESPACE ||
    payload.localName !== "decisionTable" ||
    children(payload).length !== 0
  ) {
    report(
      "Expected one Getriebe decisionTable extension containing DMN 1.3 XML",
    );
    return;
  }
  const xml = (payload.textContent ?? "").trim();
  const xmlIssues: typeof issues = [];
  const root = parseDocument(xml, xmlIssues);
  if (root !== undefined) checkIds(root, xmlIssues);
  if (xmlIssues.length > 0 || root === undefined) {
    for (const issue of xmlIssues) report(`DMN XML: ${issue.message}`);
    return;
  }
  const expressionLanguage = attr(root, "expressionLanguage");
  const typeLanguage = attr(root, "typeLanguage");
  if (
    root.namespaceURI !== DMN_NAMESPACE ||
    root.localName !== "definitions" ||
    !attr(root, "namespace")?.trim() ||
    !attr(root, "name")?.trim() ||
    (expressionLanguage !== undefined &&
      expressionLanguage !== FEEL_NAMESPACE) ||
    (typeLanguage !== undefined && typeLanguage !== FEEL_NAMESPACE) ||
    !containsOnly(root, ["itemDefinition", "decision"])
  ) {
    report("Expected DMN 1.3 Definitions with one local FEEL decision");
    return;
  }
  const decision = single(root, "decision");
  const table =
    decision === undefined ? undefined : single(decision, "decisionTable");
  const decisionId = table && attr(table, "id");
  if (
    decision === undefined ||
    !attr(decision, "name")?.trim() ||
    table === undefined ||
    decisionId === undefined ||
    !containsOnly(decision, ["decisionTable"]) ||
    !containsOnly(table, ["input", "output", "rule"]) ||
    (attr(table, "hitPolicy") ?? "UNIQUE") !== "UNIQUE" ||
    attr(table, "aggregation") !== undefined
  ) {
    report("Expected one identified Decision Table with the Unique hit policy");
    return;
  }
  const input = single(table, "input");
  const output = single(table, "output");
  const expression =
    input === undefined ? undefined : single(input, "inputExpression");
  const item = single(root, "itemDefinition");
  const itemName = item && attr(item, "name");
  const itemType = item && single(item, "typeRef");
  if (
    input === undefined ||
    !containsOnly(input, ["inputExpression"]) ||
    expression === undefined ||
    attr(expression, "typeRef") !== "number" ||
    output === undefined ||
    !containsOnly(output, []) ||
    item === undefined ||
    !itemName?.trim() ||
    !containsOnly(item, ["typeRef"]) ||
    (attr(item, "isCollection") !== "true" &&
      attr(item, "isCollection") !== "1") ||
    (attr(item, "typeLanguage") ?? FEEL_NAMESPACE) !== FEEL_NAMESPACE ||
    itemType?.textContent?.trim() !== "string" ||
    children(itemType).length !== 0 ||
    attr(output, "typeRef") !== itemName
  ) {
    report(
      "Expected one number input and one output typed as a local string collection",
    );
    return;
  }
  const [inputPort] = data.inputs;
  const [outputPort] = data.outputs;
  if (
    data.inputs.length !== 1 ||
    data.outputs.length !== 1 ||
    inputPort?.kind !== "decimal" ||
    outputPort?.kind !== "string-list" ||
    feelText(expression)?.trim() !== inputPort.name ||
    attr(output, "name") !== outputPort.name
  ) {
    report(
      "The DMN input expression and output name must match the task's bound decimal and string-list ports",
    );
    return;
  }
  const rows = dmnChildren(table, "rule");
  if (rows.length === 0) {
    report("Expected at least one rule");
    return;
  }
  const rules: DecisionRule[] = [];
  for (const row of rows) {
    const id = attr(row, "id");
    const inputEntry = single(row, "inputEntry");
    const outputEntry = single(row, "outputEntry");
    if (
      id === undefined ||
      !containsOnly(row, ["inputEntry", "outputEntry"]) ||
      inputEntry === undefined ||
      outputEntry === undefined
    ) {
      report("Each rule needs an ID, one input entry and one output entry", id);
      continue;
    }
    try {
      const interval = readDecisionInterval(feelText(inputEntry) ?? "");
      const values = readDecisionOutput(feelText(outputEntry) ?? "");
      rules.push({ id, ...interval, output: values });
    } catch (problem) {
      report(
        problem instanceof Error ? problem.message : "Invalid FEEL cell",
        id,
      );
    }
  }
  if (rules.length !== rows.length) return;
  try {
    validateDecisionCoverage(rules);
  } catch (problem) {
    if (!(problem instanceof DecisionCoverageError)) throw problem;
    report(problem.message, problem.ruleId);
    return;
  }
  return { id: decisionId, xml, rules };
}
