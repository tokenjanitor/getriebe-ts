import { randomUUID } from "node:crypto";
import type { StorageTransaction } from "@getriebe/persistence";
import { Data, Effect } from "effect";
import {
  storageOperation,
  type TransactionService,
} from "../persistence/transactions.ts";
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
import { resolveActor, SessionNotAuthenticated } from "./identity.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import { roleReferenced, userReferenced } from "./references.ts";
import {
  deleteRole,
  getRole,
  listRoles,
  type Role,
  saveRole,
} from "./roles.ts";

type WorkPermission = Exclude<Permission, "admin">;
type CurrentSession = Effect.Effect<SessionActor | undefined>;

export interface CreateUser {
  readonly username: string;
  readonly password: string;
  readonly displayName?: string;
  readonly roles?: readonly string[];
  readonly administrator?: boolean;
  readonly permissions?: readonly WorkPermission[];
}

export interface UpdateUser {
  readonly displayName?: string;
  readonly active?: boolean;
  readonly administrator?: boolean;
  readonly permissions?: readonly WorkPermission[];
}

export class AdministrationRejected extends Data.TaggedError(
  "AdministrationRejected",
)<{
  readonly reason:
    | "administrator-required"
    | "role-reader-required"
    | "user-not-found"
    | "role-not-found"
    | "last-active-admin"
    | "invalid-username"
    | "username-exists"
    | "user-in-use"
    | "current-password-incorrect"
    | "role-exists"
    | "role-in-use";
}> {}

const requireUser = Effect.fn("Administration.requireUser")(function* (
  tx: StorageTransaction,
  id: string,
) {
  const user = yield* storageOperation(() => getAccount(tx, id));
  if (user === undefined)
    return yield* new AdministrationRejected({ reason: "user-not-found" });
  return user;
});

const requireRole = Effect.fn("Administration.requireRole")(function* (
  tx: StorageTransaction,
  key: string,
) {
  const role = yield* storageOperation(() => getRole(tx, key));
  if (role === undefined)
    return yield* new AdministrationRejected({ reason: "role-not-found" });
  return role;
});

const ensureRolesExist = Effect.fn("Administration.ensureRolesExist")(
  function* (tx: StorageTransaction, keys: readonly string[]) {
    for (const key of keys) yield* requireRole(tx, key);
  },
);

const preserveAdministrator = Effect.fn("Administration.preserveAdministrator")(
  function* (tx: StorageTransaction, before: Account, after?: Account) {
    if (
      !before.active ||
      !before.permissions.includes("admin") ||
      (after?.active && after.permissions.includes("admin"))
    )
      return;

    const accounts = yield* storageOperation(() => listAccounts(tx));
    if (
      !accounts.some(
        (candidate) =>
          candidate.id !== before.id &&
          candidate.active &&
          candidate.permissions.includes("admin"),
      )
    )
      return yield* new AdministrationRejected({ reason: "last-active-admin" });
  },
);

function userPermissions(
  admin: boolean,
  work: readonly WorkPermission[],
): readonly Permission[] {
  return admin ? ["admin", ...work] : [...work];
}

function authenticatedActor(tx: StorageTransaction, session: CurrentSession) {
  return session.pipe(Effect.flatMap((actor) => resolveActor(tx, actor)));
}

export function makeAdministration(transactions: TransactionService) {
  function asAdmin<A, E>(
    session: CurrentSession,
    work: (tx: StorageTransaction, actor: Account) => Effect.Effect<A, E>,
  ) {
    return transactions.run((tx) =>
      Effect.gen(function* () {
        const actor = yield* authenticatedActor(tx, session);
        if (!actor.permissions.includes("admin"))
          return yield* new AdministrationRejected({
            reason: "administrator-required",
          });
        return yield* work(tx, actor);
      }),
    );
  }

  function asRoleReader<A, E>(
    session: CurrentSession,
    read: (tx: StorageTransaction) => Effect.Effect<A, E>,
  ) {
    return transactions.run((tx) =>
      Effect.gen(function* () {
        const actor = yield* authenticatedActor(tx, session);
        if (
          !actor.permissions.includes("admin") &&
          !actor.permissions.includes("model_manage")
        )
          return yield* new AdministrationRejected({
            reason: "role-reader-required",
          });
        return yield* read(tx);
      }),
    );
  }

  return {
    listUsers: (session: CurrentSession) =>
      asAdmin(session, (tx) => storageOperation(() => listAccounts(tx))),
    getUser: (session: CurrentSession, userId: string) =>
      asAdmin(session, (tx) => requireUser(tx, userId)),

    createUser: Effect.fn("Administration.createUser")(function* (
      session: CurrentSession,
      input: CreateUser,
    ) {
      const {
        username,
        password,
        displayName = username,
        administrator = false,
        roles = [],
        permissions = [],
      } = input;
      yield* asAdmin(session, () => Effect.void);
      if (username.trim() !== username || !username.trim())
        return yield* new AdministrationRejected({
          reason: "invalid-username",
        });

      const passwordHash = yield* hashPassword(password);
      const id = yield* Effect.sync(randomUUID);
      const sessionVersion = yield* Effect.sync(randomUUID);
      const account: Account = {
        id,
        username,
        displayName,
        active: true,
        roles,
        permissions: userPermissions(administrator, permissions),
        passwordHash,
        sessionVersion,
      };
      yield* asAdmin(session, (tx) =>
        Effect.gen(function* () {
          if (
            yield* storageOperation(() => findAccountByUsername(tx, username))
          )
            return yield* new AdministrationRejected({
              reason: "username-exists",
            });
          yield* ensureRolesExist(tx, roles);
          yield* storageOperation(() => saveAccount(tx, account));
        }),
      );
      return account;
    }),

    updateUser: (session: CurrentSession, userId: string, input: UpdateUser) =>
      asAdmin(session, (tx, actor) =>
        Effect.gen(function* () {
          const before = yield* requireUser(tx, userId);
          const {
            displayName = before.displayName,
            active = before.active,
            administrator = before.permissions.includes("admin"),
            permissions = before.permissions.filter(
              (permission) => permission !== "admin",
            ),
          } = input;
          const deactivated = before.active && !active;
          const sessionVersion = deactivated
            ? yield* Effect.sync(randomUUID)
            : before.sessionVersion;
          const changed: Account = {
            ...before,
            displayName,
            active,
            permissions: userPermissions(administrator, permissions),
            sessionVersion,
          };
          yield* preserveAdministrator(tx, before, changed);
          if (deactivated) {
            yield* storageOperation(() =>
              releaseClaims(
                tx,
                before.id,
                actorSnapshot(actor),
                "user_deactivated",
              ),
            );
          }
          yield* storageOperation(() => saveAccount(tx, changed));
          return changed;
        }),
      ),

    deleteUser: (session: CurrentSession, userId: string) =>
      asAdmin(session, (tx) =>
        Effect.gen(function* () {
          const before = yield* requireUser(tx, userId);
          yield* preserveAdministrator(tx, before);
          if (yield* storageOperation(() => userReferenced(tx, before.id)))
            return yield* new AdministrationRejected({ reason: "user-in-use" });
          yield* storageOperation(() => deleteAccount(tx, before.id));
        }),
      ),

    replaceRoles: (
      session: CurrentSession,
      userId: string,
      roles: readonly string[],
    ) =>
      asAdmin(session, (tx, actor) =>
        Effect.gen(function* () {
          const before = yield* requireUser(tx, userId);
          yield* ensureRolesExist(tx, roles);
          const changed = { ...before, roles };
          const revoked = new Set(
            before.roles.filter((role) => !changed.roles.includes(role)),
          );
          if (revoked.size > 0)
            yield* storageOperation(() =>
              releaseClaims(
                tx,
                before.id,
                actorSnapshot(actor),
                "role_revoked",
                revoked,
              ),
            );
          yield* storageOperation(() => saveAccount(tx, changed));
          return changed;
        }),
      ),

    changePassword: Effect.fn("Administration.changePassword")(function* (
      session: CurrentSession,
      currentPassword: string,
      newPassword: string,
    ) {
      const before = yield* transactions.run((tx) =>
        authenticatedActor(tx, session),
      );
      if (!(yield* verifyPassword(currentPassword, before.passwordHash)))
        return yield* new AdministrationRejected({
          reason: "current-password-incorrect",
        });

      const passwordHash = yield* hashPassword(newPassword);
      yield* transactions.run((tx) =>
        Effect.gen(function* () {
          const current = yield* authenticatedActor(tx, session);
          if (current.passwordHash !== before.passwordHash)
            return yield* new SessionNotAuthenticated();

          const sessionVersion = yield* Effect.sync(randomUUID);
          yield* storageOperation(() =>
            saveAccount(tx, { ...current, passwordHash, sessionVersion }),
          );
        }),
      );
    }),

    resetPassword: Effect.fn("Administration.resetPassword")(function* (
      session: CurrentSession,
      userId: string,
      newPassword: string,
    ) {
      yield* asAdmin(session, (tx) => requireUser(tx, userId));
      const passwordHash = yield* hashPassword(newPassword);
      yield* asAdmin(session, (tx) =>
        Effect.gen(function* () {
          const current = yield* requireUser(tx, userId);
          const sessionVersion = yield* Effect.sync(randomUUID);
          yield* storageOperation(() =>
            saveAccount(tx, { ...current, passwordHash, sessionVersion }),
          );
        }),
      );
    }),

    listRoles: (session: CurrentSession) =>
      asRoleReader(session, (tx) => storageOperation(() => listRoles(tx))),
    getRole: (session: CurrentSession, key: string) =>
      asRoleReader(session, (tx) => requireRole(tx, key)),

    createRole: (session: CurrentSession, role: Role) =>
      asAdmin(session, (tx) =>
        Effect.gen(function* () {
          if (yield* storageOperation(() => getRole(tx, role.key)))
            return yield* new AdministrationRejected({ reason: "role-exists" });
          yield* storageOperation(() => saveRole(tx, role));
          return role;
        }),
      ),

    renameRole: (session: CurrentSession, key: string, name: string) =>
      asAdmin(session, (tx) =>
        Effect.gen(function* () {
          const role = yield* requireRole(tx, key);
          const changed = { ...role, name };
          yield* storageOperation(() => saveRole(tx, changed));
          return changed;
        }),
      ),

    deleteRole: (session: CurrentSession, key: string) =>
      asAdmin(session, (tx) =>
        Effect.gen(function* () {
          const role = yield* requireRole(tx, key);
          if (
            (yield* storageOperation(() => roleReferenced(tx, role.key))) ||
            (yield* storageOperation(() => listAccounts(tx))).some((account) =>
              account.roles.includes(role.key),
            )
          )
            return yield* new AdministrationRejected({ reason: "role-in-use" });

          yield* storageOperation(() => deleteRole(tx, role.key));
        }),
      ),
  };
}
