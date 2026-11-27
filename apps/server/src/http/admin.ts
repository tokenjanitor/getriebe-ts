import { randomUUID } from "node:crypto";
import type { Persistence, StorageTransaction } from "@getriebe/persistence";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type Account,
  deleteAccount,
  findAccountByUsername,
  getAccount,
  listAccounts,
  type Permission,
  saveAccount,
} from "../auth/accounts.ts";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import { hashPassword, verifyPassword } from "../auth/password.ts";
import { roleReferenced, userReferenced } from "../auth/references.ts";
import {
  deleteRole,
  getRole,
  listRoles,
  type Role,
  saveRole,
} from "../auth/roles.ts";
import { actorSnapshot, releaseClaims } from "../worklist/repository.ts";
import { requireActor } from "./auth.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import { HttpProblem, unauthorized } from "./problems.ts";

type WorkPermission = Exclude<Permission, "admin">;
type CreateUser = {
  username: string;
  password: string;
  displayName?: string;
  roles?: string[];
  administrator?: boolean;
  permissions?: WorkPermission[];
};
type UpdateUser = {
  displayName?: string;
  active?: boolean;
  administrator?: boolean;
  permissions?: WorkPermission[];
};
type UserPath = { userId: string };
type RolePath = { roleKey: string };

const password = { type: "string", minLength: 1, maxLength: maxPasswordLength };
const name = { type: "string", minLength: 1, maxLength: 128 };
const flag = { type: "boolean" };
const key = { ...name, pattern: "^[A-Za-z_][A-Za-z0-9._-]*$" };
const roles = { type: "array", maxItems: 100, uniqueItems: true, items: key };
const permissions = {
  type: "array",
  maxItems: 2,
  uniqueItems: true,
  items: { type: "string", enum: ["model_manage", "process_start"] },
};
const userFields = { displayName: name, administrator: flag, permissions };

function bodySchema(
  properties: Record<string, object>,
  required: readonly string[] = [],
) {
  return {
    body: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties,
      required,
    },
  };
}

async function requireAdmin(
  tx: StorageTransaction,
  request: FastifyRequest,
): Promise<Account> {
  const actor = await requireActor(tx, request);
  if (!actor.permissions.includes("admin"))
    throw new HttpProblem(
      403,
      "forbidden",
      "Administrator permission required",
    );
  return actor;
}

async function requireRoleReader(
  tx: StorageTransaction,
  request: FastifyRequest,
): Promise<void> {
  const actor = await requireActor(tx, request);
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

function userMissing(): HttpProblem {
  return new HttpProblem(404, "user-not-found", "User not found");
}

function roleMissing(): HttpProblem {
  return new HttpProblem(404, "role-not-found", "Role not found");
}

async function requireUser(
  tx: StorageTransaction,
  id: string,
): Promise<Account> {
  const account = await getAccount(tx, id);
  if (account === undefined) throw userMissing();
  return account;
}

async function ensureRolesExist(
  tx: StorageTransaction,
  keys: readonly string[],
): Promise<void> {
  for (const role of keys) {
    if ((await getRole(tx, role)) === undefined) throw roleMissing();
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

export function registerAdminRoutes(
  app: FastifyInstance,
  persistence: Persistence,
): void {
  const prefix = "/api/v1";
  function asAdmin<T>(
    request: FastifyRequest,
    work: (tx: StorageTransaction, actor: Account) => Promise<T>,
  ) {
    return persistence.transaction(async (tx) =>
      work(tx, await requireAdmin(tx, request)),
    );
  }

  app.get<{ Querystring: PageQuery }>(`${prefix}/users`, async (request) =>
    asAdmin(request, async (tx) =>
      paginate(
        "users",
        (await listAccounts(tx)).map(userView),
        ({ id }) => id,
        request.query,
      ),
    ),
  );

  app.post<{ Body: CreateUser }>(
    `${prefix}/users`,
    {
      schema: bodySchema(
        {
          ...userFields,
          username: { ...name, maxLength: maxUsernameLength },
          password,
          roles,
        },
        ["username", "password"],
      ),
    },
    async (request, reply) => {
      const {
        username,
        password: secret,
        displayName = username,
        administrator = false,
        roles: roleKeys = [],
        permissions: work = [],
      } = request.body;
      await persistence.transaction((tx) => requireAdmin(tx, request));
      if (username.trim() !== username || !username.trim())
        throw new HttpProblem(400, "invalid-username", "Invalid username");
      const passwordHash = await hashPassword(secret);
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
      await asAdmin(request, async (tx) => {
        if (await findAccountByUsername(tx, username))
          throw new HttpProblem(
            409,
            "username-exists",
            "Username is already in use",
          );
        await ensureRolesExist(tx, roleKeys);
        await saveAccount(tx, account);
      });
      return reply
        .code(201)
        .header("Location", `${prefix}/users/${account.id}`)
        .send(userView(account));
    },
  );

  app.get<{ Params: UserPath }>(`${prefix}/users/:userId`, async (request) =>
    asAdmin(request, async (tx) =>
      userView(await requireUser(tx, request.params.userId)),
    ),
  );

  app.patch<{ Params: UserPath; Body: UpdateUser }>(
    `${prefix}/users/:userId`,
    { schema: bodySchema({ ...userFields, active: flag }) },
    async (request) =>
      asAdmin(request, async (tx, actor) => {
        const before = await requireUser(tx, request.params.userId);
        const {
          displayName = before.displayName,
          active = before.active,
          administrator = before.permissions.includes("admin"),
          permissions: work = before.permissions.filter(
            (permission) => permission !== "admin",
          ),
        } = request.body;
        const changed: Account = {
          ...before,
          displayName,
          active,
          permissions: userPermissions(administrator, work),
          sessionVersion:
            !active && before.active ? randomUUID() : before.sessionVersion,
        };
        await preserveAdministrator(tx, before, changed);
        if (before.active && !changed.active) {
          await releaseClaims(
            tx,
            before.id,
            actorSnapshot(actor),
            "user_deactivated",
          );
        }
        await saveAccount(tx, changed);
        return userView(changed);
      }),
  );

  app.delete<{ Params: UserPath }>(
    `${prefix}/users/:userId`,
    async (request, reply) => {
      await asAdmin(request, async (tx) => {
        const before = await requireUser(tx, request.params.userId);
        await preserveAdministrator(tx, before);
        if (await userReferenced(tx, before.id))
          throw new HttpProblem(
            409,
            "user-in-use",
            "User is referenced by process history",
          );
        await deleteAccount(tx, before.id);
      });
      return reply.code(204).send();
    },
  );

  app.put<{ Params: UserPath; Body: { roles: string[] } }>(
    `${prefix}/users/:userId/roles`,
    { schema: bodySchema({ roles }, ["roles"]) },
    async (request) =>
      asAdmin(request, async (tx, actor) => {
        const before = await requireUser(tx, request.params.userId);
        await ensureRolesExist(tx, request.body.roles);
        const changed = { ...before, roles: request.body.roles };
        const revoked = new Set(
          before.roles.filter((role) => !changed.roles.includes(role)),
        );
        if (revoked.size > 0)
          await releaseClaims(
            tx,
            before.id,
            actorSnapshot(actor),
            "role_revoked",
            revoked,
          );
        await saveAccount(tx, changed);
        return userView(changed);
      }),
  );

  app.post<{ Body: { currentPassword: string; newPassword: string } }>(
    `${prefix}/profile/password`,
    {
      schema: bodySchema({ currentPassword: password, newPassword: password }, [
        "currentPassword",
        "newPassword",
      ]),
    },
    async (request, reply) => {
      const before = await persistence.transaction((tx) =>
        requireActor(tx, request),
      );
      if (
        !(await verifyPassword(
          request.body.currentPassword,
          before.passwordHash,
        ))
      ) {
        throw new HttpProblem(
          403,
          "invalid-credentials",
          "Current password is incorrect",
        );
      }
      const passwordHash = await hashPassword(request.body.newPassword);
      await persistence.transaction(async (tx) => {
        const current = await requireActor(tx, request);
        if (current.passwordHash !== before.passwordHash) throw unauthorized();
        await saveAccount(tx, {
          ...current,
          passwordHash,
          sessionVersion: randomUUID(),
        });
      });
      return reply.code(204).send();
    },
  );

  app.post<{ Params: UserPath; Body: { newPassword: string } }>(
    `${prefix}/users/:userId/password`,
    { schema: bodySchema({ newPassword: password }, ["newPassword"]) },
    async (request, reply) => {
      await asAdmin(request, async (tx) =>
        requireUser(tx, request.params.userId),
      );
      const passwordHash = await hashPassword(request.body.newPassword);
      await asAdmin(request, async (tx) => {
        const current = await requireUser(tx, request.params.userId);
        await saveAccount(tx, {
          ...current,
          passwordHash,
          sessionVersion: randomUUID(),
        });
      });
      return reply.code(204).send();
    },
  );

  app.get<{ Querystring: PageQuery }>(`${prefix}/roles`, async (request) =>
    persistence.transaction(async (tx) => {
      await requireRoleReader(tx, request);
      return paginate(
        "roles",
        await listRoles(tx),
        (role) => role.key,
        request.query,
      );
    }),
  );

  app.get<{ Params: RolePath }>(`${prefix}/roles/:roleKey`, async (request) =>
    persistence.transaction(async (tx) => {
      await requireRoleReader(tx, request);
      const role = await getRole(tx, request.params.roleKey);
      if (role === undefined) throw roleMissing();
      return role;
    }),
  );

  app.post<{ Body: Role }>(
    `${prefix}/roles`,
    { schema: bodySchema({ key, name }, ["key", "name"]) },
    async (request, reply) => {
      const role = request.body;
      await asAdmin(request, async (tx) => {
        if (await getRole(tx, role.key))
          throw new HttpProblem(
            409,
            "role-exists",
            "Role key is already in use",
          );
        await saveRole(tx, role);
      });
      return reply
        .code(201)
        .header("Location", `${prefix}/roles/${role.key}`)
        .send(role);
    },
  );

  app.patch<{ Params: RolePath; Body: { name: string } }>(
    `${prefix}/roles/:roleKey`,
    { schema: bodySchema({ name }, ["name"]) },
    async (request) =>
      asAdmin(request, async (tx) => {
        const role = await getRole(tx, request.params.roleKey);
        if (role === undefined) throw roleMissing();
        const changed = { ...role, name: request.body.name };
        await saveRole(tx, changed);
        return changed;
      }),
  );

  app.delete<{ Params: RolePath }>(
    `${prefix}/roles/:roleKey`,
    async (request, reply) => {
      await asAdmin(request, async (tx) => {
        const role = await getRole(tx, request.params.roleKey);
        if (role === undefined) throw roleMissing();
        if (
          (await roleReferenced(tx, role.key)) ||
          (await listAccounts(tx)).some((account) =>
            account.roles.includes(role.key),
          )
        ) {
          throw new HttpProblem(
            409,
            "role-in-use",
            "Role is referenced by users, models or task history",
          );
        }
        await deleteRole(tx, role.key);
      });
      return reply.code(204).send();
    },
  );
}
