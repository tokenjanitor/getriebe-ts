import { randomUUID } from "node:crypto";
import type { Persistence, StorageTransaction } from "@getriebe/persistence";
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

export async function hasInitialized(tx: StorageTransaction): Promise<boolean> {
  return (await tx.get("server", "initialized")) === true;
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

export async function bootstrapAccounts(
  persistence: Persistence,
  options: BootstrapOptions,
): Promise<void> {
  if (await persistence.transaction(hasInitialized)) {
    return;
  }

  const demo = options.demo !== false;
  let initial: readonly InitialAccount[];
  if (demo) {
    initial = demoAccounts;
  } else {
    if (options.administrator === undefined) {
      throw new StartupConfigurationError(
        "A new non-demo installation requires an administrator password",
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
      throw new StartupConfigurationError(
        "Initial administrator credentials have invalid lengths or whitespace",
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

  const accounts = await Promise.all(
    initial.map(
      async ({ password, ...account }): Promise<Account> => ({
        ...account,
        id: randomUUID(),
        active: true,
        passwordHash: await hashPassword(password),
        sessionVersion: randomUUID(),
      }),
    ),
  );

  await persistence.transaction(async (tx) => {
    if (await hasInitialized(tx)) {
      return;
    }
    if ((await tx.list("accounts")).length > 0) {
      throw new StartupConfigurationError(
        "Existing accounts lack the server initialization marker",
      );
    }

    if (demo) {
      await tx.put("roles", "requester", { name: "Requester" });
      await tx.put("roles", "reviewer", { name: "Reviewer" });
    }
    for (const account of accounts) {
      await saveAccount(tx, account);
    }
    await tx.put("server", "initialized", true);
  });
}
