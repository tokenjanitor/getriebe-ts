import { types } from "node:util";
import { compileFunction, constants, createContext, Script } from "node:vm";
import {
  JAVASCRIPT_SCRIPT_FORMAT,
  type ScriptEvaluator,
} from "@getriebe/expressions";

const parameters = ["inputs"];

const invoke = new Script(
  `
  (() => {
    const run = globalThis.run;
    const inputs = JSON.parse(globalThis.encodedInputs);
    delete globalThis.run;
    delete globalThis.encodedInputs;
    const encode = JSON.stringify;
    const isArray = Array.isArray;
    const setPrototype = Object.setPrototypeOf;
    const isInteger = Number.isInteger;
    const PromiseConstructor = Promise;
    const then = Function.prototype.call.bind(Promise.prototype.then);
    const scalar = (value) => typeof value === "boolean" || typeof value === "string";

    try {
      const result = run(inputs);
      if (scalar(result)) return encode(result);
      if (isArray(result)) {
        const copy = setPrototype([], null);
        const length = result.length;
        if (!isInteger(length) || length < 0 || length > 0xffffffff) return 0;
        for (let i = 0; i < length; i++) {
          const value = result[i];
          if (!scalar(value)) return 0;
          copy[i] = value;
        }
        return encode(copy);
      }
      if (result instanceof PromiseConstructor) then(result, undefined, () => {});
      return 0;
    } catch {
      return 1;
    }
  })()
`,
  { filename: "getriebe-script-task" },
);

export function createJavaScriptEvaluator({
  timeoutMs = 100,
}: {
  readonly timeoutMs?: number;
} = {}): ScriptEvaluator {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0xffff_ffff)
    throw new RangeError(
      "Script timeout must be a positive 32-bit millisecond value",
    );

  return {
    format: JAVASCRIPT_SCRIPT_FORMAT,
    compile(source) {
      compileFunction(source, parameters);
      return (inputs) => {
        const context = createContext(constants.DONT_CONTEXTIFY, {
          microtaskMode: "afterEvaluate",
          codeGeneration: { strings: false, wasm: false },
        });
        context.encodedInputs = JSON.stringify(inputs);
        context.run = compileFunction(source, parameters, {
          parsingContext: context,
        });
        let result: unknown;
        try {
          result = invoke.runInContext(context, { timeout: timeoutMs });
        } catch (cause) {
          if (
            types.isNativeError(cause) &&
            Object.getOwnPropertyDescriptor(cause, "code")?.value ===
              "ERR_SCRIPT_EXECUTION_TIMEOUT"
          ) {
            throw new Error(
              `JavaScript script timed out after ${timeoutMs} ms`,
            );
          }
          throw new Error("JavaScript script invocation failed");
        }
        if (typeof result === "string") return JSON.parse(result) as unknown;
        if (result === 1)
          throw new Error("JavaScript script threw an exception");
        throw new TypeError(
          "JavaScript must return a process value synchronously",
        );
      };
    },
  };
}
