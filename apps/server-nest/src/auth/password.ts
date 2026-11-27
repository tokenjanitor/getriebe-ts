import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const saltLength = 16;
const keyLength = 32;
const parameters = { N: 32_768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const algorithm = "scrypt-v1";
const dummySalt = randomBytes(saltLength);
const dummyKey = randomBytes(keyLength);

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, parameters, (error, key) => {
      if (error !== null) {
        reject(error);
      } else {
        resolve(key);
      }
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(saltLength);
  const key = await derive(password, salt);
  return [
    algorithm,
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(
  password: string,
  hash: string | undefined,
): Promise<boolean> {
  const [tag, saltText, keyText, ...tail] = hash?.split("$") ?? [];
  const salt = Buffer.from(saltText ?? "", "base64url");
  const key = Buffer.from(keyText ?? "", "base64url");
  const valid =
    tag === algorithm &&
    tail.length === 0 &&
    salt.length === saltLength &&
    key.length === keyLength;

  const computed = await derive(password, valid ? salt : dummySalt);
  const matches = timingSafeEqual(computed, valid ? key : dummyKey);
  return valid && matches;
}
