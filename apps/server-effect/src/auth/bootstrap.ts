import { randomUUID } from "node:crypto";
import type { StorageTransaction } from "@getriebe/persistence";
import { Effect } from "effect";
import {
  storageOperation,
  type TransactionService,
} from "../persistence/transactions.ts";
import { type Account, saveAccount } from "./accounts.ts";
import { hashPassword } from "./password.ts";

export interface AdministratorOptions {
  readonly username?: string;
  readonly password: string;
}

export interface BootstrapOptions {
  readonly demo?: boolean;
  readonly administrator?: AdministratorOptions;
}

export const maxUsernameLength = 128;
export const maxPasswordLength = 256;

export class StartupConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupConfigurationError";
  }
}

export function hasInitialized(tx: StorageTransaction) {
  return storageOperation(() => tx.get("server", "initialized")).pipe(
    Effect.map((marker) => marker === true),
  );
}

type InitialAccount = Pick<
  Account,
  "username" | "displayName" | "roles" | "permissions"
> & {
  readonly password: string;
};

const demoAccounts: readonly InitialAccount[] = [
  {
    username: "admin",
    password: "admin",
    displayName: "Administrator",
    roles: [],
    permissions: ["admin", "model_manage", "process_start"],
  },
  {
    username: "requester",
    password: "requester",
    displayName: "Requester",
    roles: ["requester"],
    permissions: ["process_start"],
  },
  {
    username: "reviewer",
    password: "reviewer",
    displayName: "Reviewer",
    roles: ["reviewer"],
    permissions: [],
  },
];

export const bootstrapAccounts = Effect.fn("Auth.bootstrapAccounts")(function* (
  transactions: TransactionService,
  options: BootstrapOptions,
) {
  if (yield* transactions.run(hasInitialized)) {
    return;
  }

  const demo = options.demo !== false;
  let initial: readonly InitialAccount[];
  if (demo) {
    initial = demoAccounts;
  } else {
    if (options.administrator === undefined) {
      return yield* Effect.fail(
        new StartupConfigurationError(
          "A new non-demo installation requires an administrator password",
        ),
      );
    }
    const { username = "admin", password } = options.administrator;
    if (
      username.length === 0 ||
      username.length > maxUsernameLength ||
      username.trim() !== username ||
      password.length === 0 ||
      password.length > maxPasswordLength
    ) {
      return yield* Effect.fail(
        new StartupConfigurationError(
          "Initial administrator credentials have invalid lengths or whitespace",
        ),
      );
    }
    initial = [
      {
        username,
        password,
        displayName: "Administrator",
        roles: [],
        permissions: ["admin", "model_manage", "process_start"],
      },
    ];
  }

  const accounts = yield* Effect.forEach(
    initial,
    ({ password, ...account }) =>
      Effect.gen(function* () {
        const id = yield* Effect.sync(randomUUID);
        const passwordHash = yield* hashPassword(password);
        const sessionVersion = yield* Effect.sync(randomUUID);
        return {
          ...account,
          id,
          active: true,
          passwordHash,
          sessionVersion,
        } satisfies Account;
      }),
    { concurrency: "unbounded" },
  );

  yield* transactions.run((tx) =>
    Effect.gen(function* () {
      if (yield* hasInitialized(tx)) return;
      if ((yield* storageOperation(() => tx.list("accounts"))).length > 0) {
        return yield* Effect.fail(
          new StartupConfigurationError(
            "Existing accounts lack the server initialization marker",
          ),
        );
      }

      if (demo) {
        yield* storageOperation(() =>
          tx.put("roles", "requester", { name: "Requester" }),
        );
        yield* storageOperation(() =>
          tx.put("roles", "reviewer", { name: "Reviewer" }),
        );
      }
      for (const account of accounts) {
        yield* storageOperation(() => saveAccount(tx, account));
      }
      yield* storageOperation(() => tx.put("server", "initialized", true));
    }),
  );
});
