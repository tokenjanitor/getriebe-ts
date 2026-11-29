import { DOMParser, type Element, onWarningStopParsing } from "@xmldom/xmldom";
import type { BpmnDiagnostic } from "./model.js";

export const BPMN_NAMESPACE = "http://www.omg.org/spec/BPMN/20100524/MODEL";
export const BPMN_DI_NAMESPACE = "http://www.omg.org/spec/BPMN/20100524/DI";
export const XSD_NAMESPACE = "http://www.w3.org/2001/XMLSchema";
export const XSI_NAMESPACE = "http://www.w3.org/2001/XMLSchema-instance";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
export const EXTENSION_NAMESPACE =
  "https://tokenjanitor.github.io/getriebe/bpmn/extensions/v1";
const MAX_XML_LENGTH = 1_000_000;
const MAX_ELEMENTS = 4096;

export function children(parent: Element): Element[] {
  return Array.from(parent.childNodes).filter(
    (node): node is Element => node.nodeType === 1,
  );
}

export function bpmn(element: Element, localName: string): boolean {
  return (
    element.namespaceURI === BPMN_NAMESPACE && element.localName === localName
  );
}

export function named(parent: Element, localName: string): Element[] {
  return children(parent).filter((node) => bpmn(node, localName));
}

export function attr(element: Element, name: string): string | undefined {
  return element.getAttributeNS(null, name) ?? undefined;
}

export function error(
  issues: BpmnDiagnostic[],
  code: string,
  message: string,
  element?: Element,
): void {
  let nearest = element;
  let elementId: string | undefined;
  while (nearest) {
    elementId = attr(nearest, "id");
    if (elementId) break;
    const ancestor = nearest.parentNode;
    nearest = ancestor?.nodeType === 1 ? (ancestor as Element) : undefined;
  }
  let scope = element;
  while (scope && !bpmn(scope, "subProcess")) {
    const ancestor = scope.parentNode;
    scope = ancestor?.nodeType === 1 ? (ancestor as Element) : undefined;
  }
  const scopeId = scope && attr(scope, "id");
  const location = element as
    | (Element & {
        readonly lineNumber?: number;
        readonly columnNumber?: number;
      })
    | undefined;
  issues.push({
    severity: "error",
    code,
    message,
    ...(elementId ? { elementId } : {}),
    ...(scopeId ? { scopeId } : {}),
    ...(location?.lineNumber ? { line: location.lineNumber } : {}),
    ...(location?.columnNumber ? { column: location.columnNumber } : {}),
  });
}

export function checkAttributes(
  element: Element,
  allowed: readonly string[],
  issues: BpmnDiagnostic[],
  namespaced: readonly {
    readonly namespace: string;
    readonly local: string;
  }[] = [],
): void {
  for (const attribute of Array.from(element.attributes)) {
    if (attribute.namespaceURI === XMLNS_NAMESPACE) continue;
    if (!attribute.namespaceURI && allowed.includes(attribute.localName ?? ""))
      continue;
    if (
      namespaced.some(
        ({ namespace, local }) =>
          namespace === attribute.namespaceURI && local === attribute.localName,
      )
    )
      continue;
    error(
      issues,
      "unsupported-attribute",
      `Unsupported attribute ${attribute.name} on ${element.localName}`,
      element,
    );
  }
}

export function checkChildren(
  element: Element,
  allowed: readonly string[],
  issues: BpmnDiagnostic[],
): void {
  for (const child of children(element)) {
    if (
      child.namespaceURI === BPMN_NAMESPACE &&
      allowed.includes(child.localName ?? "")
    )
      continue;
    error(
      issues,
      "unsupported-element",
      `Unsupported ${child.nodeName} on ${element.localName}`,
      child,
    );
  }
}

// XML 1.0's NameStartChar and NameChar, excluding colon for NCName.
const nameStart =
  "A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}";
const ncName = new RegExp(
  `^[${nameStart}][${nameStart}0-9.\\-\\u00B7\\u0300-\\u036F\\u203F-\\u2040]*$`,
  "u",
);

export function isId(value: string): boolean {
  return ncName.test(value);
}

export function qname(
  text: string,
  context: Element,
  unprefixedNamespace: string | null,
): { local: string; namespace: string | null } | undefined {
  const parts = text.trim().split(":");
  const [first, second] = parts;
  if (first === undefined || !isId(first)) return undefined;
  if (parts.length === 1)
    return { local: first, namespace: unprefixedNamespace };
  if (parts.length !== 2 || second === undefined || !isId(second))
    return undefined;
  const namespace = context.lookupNamespaceURI(first);
  return namespace ? { local: second, namespace } : undefined;
}

export function parseDocument(
  xml: string,
  issues: BpmnDiagnostic[],
): Element | undefined {
  if (xml.length > MAX_XML_LENGTH) {
    error(issues, "xml-limit", "BPMN XML exceeds 1,000,000 code units");
    return;
  }
  try {
    const doc = new DOMParser({
      onError: onWarningStopParsing,
    }).parseFromString(xml, "application/xml");
    if (doc.doctype) {
      error(issues, "xml-doctype", "BPMN XML must not declare a document type");
      return;
    }
    return doc.documentElement ?? undefined;
  } catch {
    error(issues, "invalid-xml", "Document is not well-formed XML");
    return;
  }
}

export function checkIds(
  root: Element,
  issues: BpmnDiagnostic[],
): ReadonlyMap<string, Element> {
  const pending = [root];
  const ids = new Map<string, Element>();
  for (let current = 0; current < pending.length; current++) {
    const element = pending[current];
    if (!element) continue;
    const id = attr(element, "id");
    if (id !== undefined) {
      if (!isId(id))
        error(issues, "invalid-id", `Invalid XML ID: ${id}`, element);
      if (ids.has(id))
        error(issues, "duplicate-id", `Duplicate XML ID: ${id}`, element);
      ids.set(id, element);
    }
    pending.push(...children(element));
    if (pending.length > MAX_ELEMENTS) {
      error(issues, "xml-limit", `BPMN XML exceeds ${MAX_ELEMENTS} elements`);
      break;
    }
  }
  return ids;
}

export type { Element } from "@xmldom/xmldom";
