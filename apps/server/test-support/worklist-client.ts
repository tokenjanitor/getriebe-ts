import { BPMN_NAMESPACE } from "@getriebe/bpmn";
import type { FastifyInstance } from "fastify";
import { loginSession, sessionHeaders } from "./session-client.ts";

export const orderApprovalXml = `<definitions xmlns="${BPMN_NAMESPACE}" xmlns:xs="http://www.w3.org/2001/XMLSchema"
  targetNamespace="urn:approval">
  <itemDefinition id="AmountType" structureRef="xs:long"/>
  <itemDefinition id="FlagType" structureRef="xs:boolean"/>
  <resource id="reviewer"/>
  <process id="purchase" isExecutable="true">
    <dataObject id="amount" itemSubjectRef="AmountType"/>
    <property id="approved" itemSubjectRef="FlagType"/>
    <startEvent id="begin"/><endEvent id="done"/>
    <userTask id="review">
      <potentialOwner id="reviewOwner"><resourceRef>reviewer</resourceRef></potentialOwner>
      <ioSpecification>
        <dataInput id="inputAmount" name="amountToReview" itemSubjectRef="AmountType"/>
        <dataOutput id="outputApproved" name="approved" itemSubjectRef="FlagType"/>
        <inputSet><dataInputRefs>inputAmount</dataInputRefs></inputSet>
        <outputSet><dataOutputRefs>outputApproved</dataOutputRefs></outputSet>
      </ioSpecification>
      <dataInputAssociation><sourceRef>amount</sourceRef><targetRef>inputAmount</targetRef></dataInputAssociation>
      <dataOutputAssociation><sourceRef>outputApproved</sourceRef><targetRef>approved</targetRef></dataOutputAssociation>
    </userTask>
    <sequenceFlow id="enter" sourceRef="begin" targetRef="review"/>
    <sequenceFlow id="exit" sourceRef="review" targetRef="done"/>
  </process>
</definitions>`;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export async function signedClient(
  app: FastifyInstance,
  username: string,
  password = username,
) {
  const session = await loginSession(app, username, password);
  return (method: Method, path: string, payload?: object | string) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        ...sessionHeaders(session),
        ...(typeof payload === "string"
          ? { "Content-Type": "application/xml" }
          : {}),
      },
      ...(payload === undefined ? {} : { payload }),
    });
}
