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
  ) => Effect.Effect<ProcessData, ServiceInvocationError>;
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
    signal: AbortSignal,
  ) => Values<O> | Promise<Values<O>>,
): ServiceHandler {
  return defineEffectServiceHandler(contract, (input, context) =>
    Effect.tryPromise({
      try: async (signal) => run(input, context, signal),
      catch: (cause) => cause,
    }),
  );
}

export function defineEffectServiceHandler<
  const I extends ServiceFields,
  const O extends ServiceFields,
  E,
>(
  contract: { readonly inputs: I; readonly outputs: O },
  run: (
    input: Values<I>,
    context: ServiceContext,
  ) => Effect.Effect<Values<O>, E>,
): ServiceHandler {
  return {
    inputs: Object.freeze({ ...contract.inputs }),
    outputs: Object.freeze({ ...contract.outputs }),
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
