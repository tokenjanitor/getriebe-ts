import { randomUUID } from "node:crypto";
import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import { Inject, Injectable } from "@nestjs/common";
import { type PageQuery, paginate } from "../http/pagination.ts";
import { HttpProblem, unauthorized } from "../http/problems.ts";
import { type ServerRuntime, serverRuntime } from "../runtime-token.ts";
import { actorSnapshot, releaseClaims } from "../worklist/repository.ts";
import {
  type Account,
  deleteAccount,
  findAccountByUsername,
  getAccount,
  listAccounts,
  type Permission,
  type SessionActor,
  saveAccount,
} from "./accounts.ts";
import { requireActor } from "./identity.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import { roleReferenced, userReferenced } from "./references.ts";
import {
  deleteRole,
  getRole,
  listRoles,
  type Role,
  saveRole,
} from "./roles.ts";

export type WorkPermission = Exclude<Permission, "admin">;
export interface CreateUser {
  username: string;
  password: string;
  displayName?: string;
  roles?: string[];
  administrator?: boolean;
  permissions?: WorkPermission[];
}
export interface UpdateUser {
  displayName?: string;
  active?: boolean;
  administrator?: boolean;
  permissions?: WorkPermission[];
}

type Session = SessionActor | undefined;

async function requireAdmin(
  tx: StorageTransaction,
  session: Session,
): Promise<Account> {
  const actor = await requireActor(tx, session);
  if (!actor.permissions.includes("admin")) {
    throw new HttpProblem(
      403,
      "forbidden",
      "Administrator permission required",
    );
  }
  return actor;
}

async function requireRoleReader(
  tx: StorageTransaction,
  session: Session,
): Promise<void> {
  const actor = await requireActor(tx, session);
  if (
    !actor.permissions.includes("admin") &&
    !actor.permissions.includes("model_manage")
  ) {
    throw new HttpProblem(
      403,
      "forbidden",
      "Administrator or modeling permission required",
    );
  }
}

function userView(account: Account) {
  const { id, username, displayName, active, roles, permissions } = account;
  return {
    id,
    username,
    displayName,
    active,
    roles,
    permissions,
    administrator: permissions.includes("admin"),
  };
}

function roleMissing(): HttpProblem {
  return new HttpProblem(404, "role-not-found", "Role not found");
}

async function requireUser(
  tx: StorageTransaction,
  id: string,
): Promise<Account> {
  const account = await getAccount(tx, id);
  if (account === undefined)
    throw new HttpProblem(404, "user-not-found", "User not found");
  return account;
}

async function requireRole(tx: StorageTransaction, key: string): Promise<Role> {
  const role = await getRole(tx, key);
  if (role === undefined) throw roleMissing();
  return role;
}

async function ensureRolesExist(
  tx: StorageTransaction,
  keys: readonly string[],
): Promise<void> {
  for (const key of keys) {
    await requireRole(tx, key);
  }
}

async function preserveAdministrator(
  tx: StorageTransaction,
  before: Account,
  after?: Account,
): Promise<void> {
  if (
    !before.active ||
    !before.permissions.includes("admin") ||
    (after?.active && after.permissions.includes("admin"))
  )
    return;
  if (
    !(await listAccounts(tx)).some(
      (candidate) =>
        candidate.id !== before.id &&
        candidate.active &&
        candidate.permissions.includes("admin"),
    )
  ) {
    throw new HttpProblem(
      409,
      "last-active-admin",
      "The last active administrator must be retained",
    );
  }
}

function userPermissions(
  admin: boolean,
  work: readonly WorkPermission[],
): readonly Permission[] {
  return admin ? ["admin", ...work] : [...work];
}

@Injectable()
export class AccountAdministration {
  readonly #persistence: Persistence;

  constructor(@Inject(serverRuntime) runtime: ServerRuntime) {
    this.#persistence = runtime.persistence;
  }

  #asAdmin<T>(
    session: Session,
    work: (tx: StorageTransaction, actor: Account) => Promise<T>,
  ) {
    return this.#persistence.transaction(async (tx) =>
      work(tx, await requireAdmin(tx, session)),
    );
  }

  listUsers(session: Session, query: PageQuery) {
    return this.#asAdmin(session, async (tx) =>
      paginate(
        "users",
        (await listAccounts(tx)).map(userView),
        ({ id }) => id,
        query,
      ),
    );
  }

  async createUser(session: Session, body: CreateUser) {
    const {
      username,
      password,
      displayName = username,
      administrator = false,
      roles: roleKeys = [],
      permissions: work = [],
    } = body;
    await this.#persistence.transaction((tx) => requireAdmin(tx, session));
    if (username.trim() !== username || !username.trim()) {
      throw new HttpProblem(400, "invalid-username", "Invalid username");
    }
    const passwordHash = await hashPassword(password);
    const account: Account = {
      id: randomUUID(),
      username,
      displayName,
      active: true,
      roles: roleKeys,
      permissions: userPermissions(administrator, work),
      passwordHash,
      sessionVersion: randomUUID(),
    };
    await this.#asAdmin(session, async (tx) => {
      if (await findAccountByUsername(tx, username)) {
        throw new HttpProblem(
          409,
          "username-exists",
          "Username is already in use",
        );
      }
      await ensureRolesExist(tx, roleKeys);
      await saveAccount(tx, account);
    });
    return userView(account);
  }

  getUser(session: Session, id: string) {
    return this.#asAdmin(session, async (tx) =>
      userView(await requireUser(tx, id)),
    );
  }

  updateUser(session: Session, id: string, body: UpdateUser) {
    return this.#asAdmin(session, async (tx, actor) => {
      const before = await requireUser(tx, id);
      const {
        displayName = before.displayName,
        active = before.active,
        administrator = before.permissions.includes("admin"),
        permissions: work = before.permissions.filter(
          (permission) => permission !== "admin",
        ),
      } = body;
      const changed = {
        ...before,
        displayName,
        active,
        permissions: userPermissions(administrator, work),
        sessionVersion:
          !active && before.active ? randomUUID() : before.sessionVersion,
      };
      await preserveAdministrator(tx, before, changed);
      if (before.active && !changed.active) {
        await releaseClaims(tx, id, actorSnapshot(actor), "user_deactivated");
      }
      await saveAccount(tx, changed);
      return userView(changed);
    });
  }

  deleteUser(session: Session, id: string) {
    return this.#asAdmin(session, async (tx) => {
      await preserveAdministrator(tx, await requireUser(tx, id));
      if (await userReferenced(tx, id)) {
        throw new HttpProblem(
          409,
          "user-in-use",
          "User is referenced by process history",
        );
      }
      await deleteAccount(tx, id);
    });
  }

  setUserRoles(session: Session, id: string, roles: readonly string[]) {
    return this.#asAdmin(session, async (tx, actor) => {
      const before = await requireUser(tx, id);
      await ensureRolesExist(tx, roles);
      const changed = { ...before, roles };
      const revoked = new Set(
        before.roles.filter((role) => !roles.includes(role)),
      );
      if (revoked.size > 0) {
        await releaseClaims(
          tx,
          id,
          actorSnapshot(actor),
          "role_revoked",
          revoked,
        );
      }
      await saveAccount(tx, changed);
      return userView(changed);
    });
  }

  async changePassword(
    session: Session,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const before = await this.#persistence.transaction((tx) =>
      requireActor(tx, session),
    );
    if (!(await verifyPassword(currentPassword, before.passwordHash))) {
      throw new HttpProblem(
        403,
        "invalid-credentials",
        "Current password is incorrect",
      );
    }
    const passwordHash = await hashPassword(newPassword);
    await this.#persistence.transaction(async (tx) => {
      const current = await requireActor(tx, session);
      if (current.passwordHash !== before.passwordHash) throw unauthorized();
      await saveAccount(tx, {
        ...current,
        passwordHash,
        sessionVersion: randomUUID(),
      });
    });
  }

  async resetPassword(
    session: Session,
    id: string,
    newPassword: string,
  ): Promise<void> {
    await this.#asAdmin(session, (tx) => requireUser(tx, id));
    const passwordHash = await hashPassword(newPassword);
    await this.#asAdmin(session, async (tx) => {
      const current = await requireUser(tx, id);
      await saveAccount(tx, {
        ...current,
        passwordHash,
        sessionVersion: randomUUID(),
      });
    });
  }

  listRoles(session: Session, query: PageQuery) {
    return this.#persistence.transaction(async (tx) => {
      await requireRoleReader(tx, session);
      return paginate("roles", await listRoles(tx), (role) => role.key, query);
    });
  }

  getRole(session: Session, key: string) {
    return this.#persistence.transaction(async (tx) => {
      await requireRoleReader(tx, session);
      return requireRole(tx, key);
    });
  }

  createRole(session: Session, role: Role) {
    return this.#asAdmin(session, async (tx) => {
      if (await getRole(tx, role.key)) {
        throw new HttpProblem(409, "role-exists", "Role key is already in use");
      }
      await saveRole(tx, role);
      return role;
    });
  }

  renameRole(session: Session, key: string, name: string) {
    return this.#asAdmin(session, async (tx) => {
      const role = await requireRole(tx, key);
      const changed = { ...role, name };
      await saveRole(tx, changed);
      return changed;
    });
  }

  deleteRole(session: Session, key: string) {
    return this.#asAdmin(session, async (tx) => {
      await requireRole(tx, key);
      if (
        (await roleReferenced(tx, key)) ||
        (await listAccounts(tx)).some((account) => account.roles.includes(key))
      ) {
        throw new HttpProblem(
          409,
          "role-in-use",
          "Role is referenced by users, models or task history",
        );
      }
      await deleteRole(tx, key);
    });
  }
}
