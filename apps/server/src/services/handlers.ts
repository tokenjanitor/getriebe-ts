import type {
  ProcessData,
  ProcessValue,
  ValueKind,
} from "@getriebe/process-values";
import { Data, Effect } from "effect";

export type ServiceFields = Readonly<Record<string, ValueKind>>;

export interface ServiceContract {
  readonly inputs: ServiceFields;
  readonly outputs: ServiceFields;
  readonly faultCodes?: readonly string[];
}

const serviceFaultBrand = Symbol("ServiceFault");

export class ServiceFault {
  readonly [serviceFaultBrand] = true;
  readonly code: string;

  constructor(code: string) {
    this.code = code;
  }
}

export function fault(code: string): ServiceFault {
  return new ServiceFault(code);
}

export interface ServiceContext {
  readonly instanceId: string;
  readonly versionId: string;
  readonly executionId: string;
  readonly attemptId: string;
}

export class ServiceInvocationError extends Data.TaggedError(
  "ServiceInvocationError",
)<{
  readonly cause: unknown;
}> {}

export interface ServiceHandler extends ServiceContract {
  readonly invoke: (
    inputs: ProcessData,
    context: ServiceContext,
  ) => Effect.Effect<ProcessData | ServiceFault, ServiceInvocationError>;
}

type Values<Fields extends ServiceFields> = {
  readonly [Name in keyof Fields]: Extract<
    ProcessValue,
    { kind: Fields[Name] }
  >;
};

export function defineServiceHandler<
  const I extends ServiceFields,
  const O extends ServiceFields,
>(
  contract: {
    readonly inputs: I;
    readonly outputs: O;
    readonly faultCodes?: readonly string[];
  },
  run: (input: Values<I>, context: ServiceContext) => Values<O> | ServiceFault,
): ServiceHandler {
  return defineEffectServiceHandler(contract, (input, context) =>
    Effect.try({
      try: () => run(input, context),
      catch: (cause) => cause,
    }),
  );
}

export function defineEffectServiceHandler<
  const I extends ServiceFields,
  const O extends ServiceFields,
  E,
>(
  contract: {
    readonly inputs: I;
    readonly outputs: O;
    readonly faultCodes?: readonly string[];
  },
  run: (
    input: Values<I>,
    context: ServiceContext,
  ) => Effect.Effect<Values<O> | ServiceFault, E>,
): ServiceHandler {
  return {
    inputs: Object.freeze({ ...contract.inputs }),
    outputs: Object.freeze({ ...contract.outputs }),
    ...(contract.faultCodes === undefined
      ? {}
      : { faultCodes: Object.freeze([...contract.faultCodes]) }),
    invoke: (input, context) =>
      Effect.suspend(() => run(input as Values<I>, context)).pipe(
        Effect.mapError((cause) => new ServiceInvocationError({ cause })),
      ),
  };
}

export function matchesPorts(
  fields: ServiceFields,
  ports: readonly { readonly name: string; readonly kind: ValueKind }[],
): boolean {
  return (
    Object.keys(fields).length === ports.length &&
    ports.every(
      ({ name, kind }) => Object.hasOwn(fields, name) && fields[name] === kind,
    )
  );
}
