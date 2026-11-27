import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { Data, Effect } from "effect";

const saltLength = 16;
const keyLength = 32;
const parameters = { N: 32_768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const algorithm = "scrypt-v1";
const dummySalt = randomBytes(saltLength);
const dummyKey = randomBytes(keyLength);

export class PasswordFailure extends Data.TaggedError("PasswordFailure")<{
  readonly cause: Error;
}> {}

function derive(password: string, salt: Buffer) {
  return Effect.callback<Buffer, PasswordFailure>((resume) => {
    scrypt(password, salt, keyLength, parameters, (error, key) => {
      resume(
        error === null
          ? Effect.succeed(key)
          : Effect.fail(new PasswordFailure({ cause: error })),
      );
    });
  });
}

export const hashPassword = Effect.fn("Auth.hashPassword")(function* (
  password: string,
) {
  const salt = yield* Effect.sync(() => randomBytes(saltLength));
  const key = yield* derive(password, salt);
  return [
    algorithm,
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$");
});

export const verifyPassword = Effect.fn("Auth.verifyPassword")(function* (
  password: string,
  hash: string | undefined,
) {
  const [tag, saltText, keyText, ...tail] = hash?.split("$") ?? [];
  const salt = Buffer.from(saltText ?? "", "base64url");
  const key = Buffer.from(keyText ?? "", "base64url");
  const valid =
    tag === algorithm &&
    tail.length === 0 &&
    salt.length === saltLength &&
    key.length === keyLength;

  const computed = yield* derive(password, valid ? salt : dummySalt);
  const matches = timingSafeEqual(computed, valid ? key : dummyKey);
  return valid && matches;
});
