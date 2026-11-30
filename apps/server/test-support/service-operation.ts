import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  type HttpClient,
  json,
} from "../../server-test/support/http-client.ts";
import type { ModeledErrorEvent } from "../src/instances/repository.ts";

const fixture = (name: string) =>
  readFileSync(
    new URL(`../../../packages/bpmn/fixtures/${name}`, import.meta.url),
    "utf8",
  );
export const bpmn = fixture("service-operation.bpmn");
export const schemaFiles = { "reservation.xsd": fixture("reservation.xsd") };
export const closed = "DELIVERY_WINDOW_CLOSED";

export const ports = {
  inputs: { slotId: "string", warehouseId: "string" },
  outputs: { reservationId: "string" },
} as const;

export interface Deployment {
  readonly modelId: string;
  readonly versionId: string;
}
export interface Instance {
  readonly status: string;
  readonly data: Readonly<Record<string, string>>;
  readonly issues: readonly {
    readonly type: string;
    readonly bpmnElementId: string;
  }[];
  readonly userTasks: readonly {
    readonly id: string;
    readonly bpmnElementId: string;
    readonly state: string;
  }[];
  readonly serviceTasks: readonly {
    readonly id: string;
    readonly state: string;
    readonly attempts: readonly {
      readonly id: string;
      readonly state: string;
      readonly faultCode?: string;
    }[];
  }[];
  readonly modeledErrors?: readonly ModeledErrorEvent[];
}

export async function start(
  admin: HttpClient,
  deployment: Deployment,
  data: Record<string, string>,
) {
  return json<{ id: string }>(
    await admin("POST", `/models/${deployment.modelId}/instances`, {
      versionId: deployment.versionId,
      data,
    }),
    201,
  );
}

export async function settled(admin: HttpClient, id: string, expected: string) {
  const deadline = Date.now() + 5_000;
  let instance: Instance;
  do {
    instance = await json<Instance>(await admin("GET", `/instances/${id}`));
    if (instance.serviceTasks[0]?.state === expected) return instance;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`Expected ${expected}, received ${JSON.stringify(instance)}`);
}
