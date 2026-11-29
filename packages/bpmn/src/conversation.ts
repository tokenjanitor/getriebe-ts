import { formalMessageExpression } from "./message.js";
import type { BpmnMessageExchange, BpmnNode, BpmnScope } from "./model.js";
import { localRef, type ReadContext } from "./profile.js";
import {
  attr,
  checkAttributes,
  checkChildren,
  type Element,
  error,
  isId,
  named,
  qname,
  XSD_NAMESPACE,
} from "./xml.js";

type Context = Pick<ReadContext, "issues" | "namespace" | "language">;

function reference(element: Element, name: string, context: Context) {
  return localRef(attr(element, name) ?? "", element, context.namespace);
}

function references(element: Element, name: string, context: Context) {
  return named(element, name).map((child) => {
    checkAttributes(child, [], context.issues);
    checkChildren(child, [], context.issues);
    return localRef(child.textContent ?? "", child, context.namespace);
  });
}

function propertiesFor(
  property: Element,
  messages: readonly [
    Extract<BpmnNode, { kind: "sendTask" }>,
    Extract<BpmnNode, { kind: "messageCatch" }>,
  ],
  context: Context,
) {
  const { issues } = context;
  checkAttributes(property, ["id", "name", "type"], issues);
  checkChildren(
    property,
    ["documentation", "correlationPropertyRetrievalExpression"],
    issues,
  );
  const lexicalType = attr(property, "type");
  const type = lexicalType
    ? qname(lexicalType, property, property.lookupNamespaceURI(null))
    : undefined;
  const retrievals = named(property, "correlationPropertyRetrievalExpression");
  if (
    (lexicalType !== undefined &&
      (type?.namespace !== XSD_NAMESPACE || type.local !== "string")) ||
    retrievals.length !== 2
  )
    return undefined;

  const fields: string[] = [];
  for (const { message } of messages) {
    const selected = retrievals.filter(
      (entry) => reference(entry, "messageRef", context) === message.type.id,
    );
    const retrieval = selected[0];
    if (!retrieval || selected.length !== 1) return undefined;
    checkAttributes(retrieval, ["id", "messageRef"], issues);
    checkChildren(retrieval, ["documentation", "messagePath"], issues);
    const paths = named(retrieval, "messagePath");
    const expression = formalMessageExpression(paths[0], context, true);
    const field = expression?.replace(/^\.\//u, "");
    if (
      paths.length !== 1 ||
      !field ||
      !isId(field) ||
      !Object.hasOwn(message.fields, field) ||
      message.fields[field]?.kind !== "string" ||
      message.fields[field]?.required !== true
    )
      return undefined;
    fields.push(field);
  }
  return fields;
}

function downstream(
  scope: BpmnScope,
  roots: readonly string[],
  exclude?: string,
) {
  const outgoing = new Map<string, string[]>();
  function connect(source: string, target: string) {
    const destinations = outgoing.get(source) ?? [];
    destinations.push(target);
    outgoing.set(source, destinations);
  }
  for (const { source, target } of scope.flows) connect(source, target);
  for (const node of scope.nodes)
    if (node.kind === "boundaryTimer" || node.kind === "boundaryError")
      connect(node.attachedTo, node.id);
  const reached = new Set<string>();
  const pending = [...roots];
  for (const id of pending) {
    if (id === exclude || reached.has(id)) continue;
    reached.add(id);
    pending.push(...(outgoing.get(id) ?? []));
  }
  return reached;
}

export function readMessageExchanges(
  root: Element,
  scope: BpmnScope,
  processId: string,
  locations: ReadonlyMap<string, Element>,
  context: Context,
): readonly BpmnMessageExchange[] {
  const { issues } = context;
  const nodes = new Map<string, { node: BpmnNode; scope: BpmnScope }>();
  function collect(current: BpmnScope) {
    for (const node of current.nodes) {
      nodes.set(node.id, { node, scope: current });
      if (node.kind === "subProcess") collect(node.scope);
    }
  }
  collect(scope);
  const exchanges: BpmnMessageExchange[] = [];
  const used = new Set<string>();
  for (const collaboration of named(root, "collaboration")) {
    checkAttributes(collaboration, ["id", "name", "isClosed"], issues);
    checkChildren(
      collaboration,
      [
        "documentation",
        "participant",
        "messageFlow",
        "conversation",
        "subConversation",
        "conversationLink",
      ],
      issues,
    );
    const participants = new Map(
      named(collaboration, "participant").map((element) => [
        attr(element, "id"),
        element,
      ]),
    );
    const flows = new Map(
      named(collaboration, "messageFlow").map((element) => [
        attr(element, "id"),
        element,
      ]),
    );
    const processParticipants = [...participants].filter(
      ([, participant]) =>
        reference(participant, "processRef", context) === processId,
    );
    for (const [id, flow] of flows) {
      checkAttributes(
        flow,
        ["id", "name", "sourceRef", "targetRef", "messageRef"],
        issues,
      );
      checkChildren(flow, ["documentation"], issues);
      if (
        !id ||
        reference(flow, "sourceRef", context) === undefined ||
        reference(flow, "targetRef", context) === undefined
      )
        error(
          issues,
          "invalid-message-flow",
          "Expected a Message Flow with local source and target",
          flow,
        );
    }

    for (const conversation of [
      ...named(collaboration, "conversation"),
      ...named(collaboration, "subConversation"),
    ]) {
      checkAttributes(conversation, ["id", "name"], issues);
      checkChildren(
        conversation,
        [
          "documentation",
          "participantRef",
          "messageFlowRef",
          "correlationKey",
          "conversation",
        ],
        issues,
      );
      const group = named(conversation, "conversation");
      for (const child of group) {
        checkAttributes(child, ["id", "name"], issues);
        checkChildren(
          child,
          ["documentation", "participantRef", "messageFlowRef"],
          issues,
        );
      }
      const ids = [conversation, ...group].flatMap((element) =>
        references(element, "messageFlowRef", context),
      );
      const keys = named(conversation, "correlationKey");
      if (ids.length === 0 && keys.length === 0) continue;
      const key = keys[0];
      const keyId = key && attr(key, "id");
      const propertyIds = key
        ? references(key, "correlationPropertyRef", context)
        : [];
      if (key) {
        checkAttributes(key, ["id", "name"], issues);
        checkChildren(key, ["documentation", "correlationPropertyRef"], issues);
      }
      const property = propertyIds[0] && locations.get(propertyIds[0]);
      const declared =
        property && named(root, "correlationProperty").includes(property);
      const conversationParticipants = references(
        conversation,
        "participantRef",
        context,
      );
      const matching = ids.flatMap((id) => {
        const flow = flows.get(id);
        if (flow === undefined) return [];
        return [
          {
            flow,
            source: reference(flow, "sourceRef", context),
            target: reference(flow, "targetRef", context),
          },
        ];
      });
      const outbound = matching.find(
        ({ source }) =>
          source !== undefined && nodes.get(source)?.node.kind === "sendTask",
      );
      const inbound = matching.find(
        ({ target }) =>
          target !== undefined &&
          nodes.get(target)?.node.kind === "messageCatch",
      );
      const send = outbound?.source && nodes.get(outbound.source);
      const receive = inbound?.target && nodes.get(inbound.target);
      const report = (message: string) =>
        error(issues, "invalid-message-conversation", message, conversation);
      if (
        ids.length !== 2 ||
        new Set(ids).size !== 2 ||
        keys.length !== 1 ||
        !keyId ||
        propertyIds.length !== 1 ||
        !property ||
        !declared ||
        !outbound ||
        !inbound ||
        !send ||
        send.node.kind !== "sendTask" ||
        !receive ||
        receive.node.kind !== "messageCatch" ||
        !outbound.target ||
        outbound.target !== inbound.source ||
        !participants.has(outbound.target) ||
        processParticipants.length !== 1 ||
        processParticipants[0]?.[0] === outbound.target ||
        conversationParticipants.length !== 2 ||
        !conversationParticipants.includes(outbound.target) ||
        !conversationParticipants.includes(processParticipants[0]?.[0]) ||
        reference(outbound.flow, "messageRef", context) !==
          send.node.message.type.id ||
        reference(inbound.flow, "messageRef", context) !==
          receive.node.message.type.id
      ) {
        report(
          "Expected one Send Task and one Message Catch Event exchanging two Messages with the same participant under one CorrelationKey",
        );
        continue;
      }
      if (
        used.has(send.node.id) ||
        used.has(receive.node.id) ||
        send.scope !== receive.scope ||
        !downstream(send.scope, [send.node.id]).has(receive.node.id) ||
        downstream(
          send.scope,
          send.scope.nodes
            .filter(({ kind }) => kind === "start" || kind === "messageStart")
            .map(({ id }) => id),
          send.node.id,
        ).has(receive.node.id)
      ) {
        report(
          "The Send Task must precede its distinct Message Catch Event in the same execution scope",
        );
        continue;
      }
      const [outgoingField, incomingField] =
        propertiesFor(property, [send.node, receive.node], context) ?? [];
      if (!outgoingField || !incomingField) {
        report(
          "Correlation requires one required string field in each Message and a direct XPath retrieval for each field",
        );
        continue;
      }
      used.add(send.node.id);
      used.add(receive.node.id);
      exchanges.push({
        keyId,
        sendTaskId: send.node.id,
        catchEventId: receive.node.id,
        outgoingField,
        incomingField,
      });
    }
  }
  for (const { node } of nodes.values()) {
    if (
      (node.kind === "sendTask" || node.kind === "messageCatch") &&
      !used.has(node.id)
    )
      error(
        issues,
        "missing-message-conversation",
        "Expected a correlated Conversation connecting this element to its exchange",
        locations.get(node.id),
      );
  }
  return exchanges;
}
