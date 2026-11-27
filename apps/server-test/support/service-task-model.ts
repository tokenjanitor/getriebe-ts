import {
  BPMN_NAMESPACE,
  EXTENSION_NAMESPACE,
} from "../../../packages/bpmn/dist/index.js";

const start = '<bpmn:startEvent id="start"/>';
const end = '<bpmn:endEvent id="end"/>';
const task = `<bpmn:serviceTask id="service" getriebe:handler="receipt">
  <bpmn:ioSpecification>
    <bpmn:dataInput id="input" name="amount" itemSubjectRef="Decimal"/>
    <bpmn:dataOutput id="output" name="receipt" itemSubjectRef="Text"/>
    <bpmn:inputSet><bpmn:dataInputRefs>input</bpmn:dataInputRefs></bpmn:inputSet>
    <bpmn:outputSet><bpmn:dataOutputRefs>output</bpmn:dataOutputRefs></bpmn:outputSet>
  </bpmn:ioSpecification>
  <bpmn:dataInputAssociation><bpmn:sourceRef>amount</bpmn:sourceRef><bpmn:targetRef>input</bpmn:targetRef></bpmn:dataInputAssociation>
  <bpmn:dataOutputAssociation><bpmn:sourceRef>output</bpmn:sourceRef><bpmn:targetRef>receipt</bpmn:targetRef></bpmn:dataOutputAssociation>
</bpmn:serviceTask>`;
const userTask = `<bpmn:userTask id="edit">
  <bpmn:potentialOwner><bpmn:resourceRef>reviewer</bpmn:resourceRef></bpmn:potentialOwner>
  <bpmn:ioSpecification>
    <bpmn:dataOutput id="editOutput" name="changedAmount" itemSubjectRef="Decimal"/>
    <bpmn:inputSet/>
    <bpmn:outputSet><bpmn:dataOutputRefs>editOutput</bpmn:dataOutputRefs></bpmn:outputSet>
  </bpmn:ioSpecification>
  <bpmn:dataOutputAssociation><bpmn:sourceRef>editOutput</bpmn:sourceRef><bpmn:targetRef>amount</bpmn:targetRef></bpmn:dataOutputAssociation>
</bpmn:userTask>`;

function flow(id: string, source: string, target: string): string {
  return `<bpmn:sequenceFlow id="${id}" sourceRef="${source}" targetRef="${target}"/>`;
}

export function serviceTaskModel(parallel = false): string {
  const body = parallel
    ? '<bpmn:parallelGateway id="split"/><bpmn:parallelGateway id="join"/>' +
      userTask +
      flow("toSplit", "start", "split") +
      flow("toService", "split", "service") +
      flow("toEdit", "split", "edit") +
      flow("serviceJoin", "service", "join") +
      flow("editJoin", "edit", "join") +
      flow("toEnd", "join", "end")
    : flow("toService", "start", "service") + flow("toEnd", "service", "end");
  return `<bpmn:definitions xmlns:bpmn="${BPMN_NAMESPACE}" xmlns:getriebe="${EXTENSION_NAMESPACE}"
        xmlns:xsd="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:service-example">
      <bpmn:itemDefinition id="Decimal" structureRef="xsd:decimal"/>
      <bpmn:itemDefinition id="Text" structureRef="xsd:string"/>
      <bpmn:resource id="reviewer"/>
      <bpmn:process id="orders" isExecutable="true">
        <bpmn:dataObject id="amount" itemSubjectRef="Decimal"/>
        <bpmn:dataObject id="receipt" itemSubjectRef="Text"/>
        ${start}${end}${task}${body}
      </bpmn:process>
    </bpmn:definitions>`;
}
