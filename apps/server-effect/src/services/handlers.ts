import type {
  ProcessData,
  ProcessValue,
  ValueKind,
} from "@getriebe/process-values";

export type ServiceFields = Readonly<Record<string, ValueKind>>;

export interface ServiceContract {
  readonly inputs: ServiceFields;
  readonly outputs: ServiceFields;
}

export interface ServiceContext {
  readonly instanceId: string;
  readonly versionId: string;
  readonly executionId: string;
  readonly attemptId: string;
}

export interface ServiceHandler extends ServiceContract {
  readonly invoke: (
    inputs: ProcessData,
    context: ServiceContext,
  ) => ProcessData | Promise<ProcessData>;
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
  contract: { readonly inputs: I; readonly outputs: O },
  run: (
    input: Values<I>,
    context: ServiceContext,
  ) => Values<O> | Promise<Values<O>>,
): ServiceHandler {
  return {
    inputs: Object.freeze({ ...contract.inputs }),
    outputs: Object.freeze({ ...contract.outputs }),
    invoke: (input, context) => run(input as Values<I>, context),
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
