import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import type { Account } from "../auth/accounts.ts";
import {
  type AdministrationRejected,
  type CreateUser,
  makeAdministration,
  type UpdateUser,
} from "../auth/administration.ts";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import type { SessionNotAuthenticated } from "../auth/identity.ts";
import type { PasswordFailure } from "../auth/password.ts";
import type { Role } from "../auth/roles.ts";
import type {
  StorageFailure,
  TransactionService,
} from "../persistence/transactions.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import {
  HttpProblem,
  httpEffect,
  httpFailure,
  toProblem,
  unauthorized,
} from "./problems.ts";
import { jsonResponse, type RequestContext, type Routes } from "./transport.ts";

type UserPath = { userId: string };
type RolePath = { roleKey: string };

const password = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(maxPasswordLength),
);
const name = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
);
const key = name.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9._-]*$/));
const roles = Schema.Array(key).check(
  Schema.isMaxLength(100),
  Schema.isUnique(),
);
const permissions = Schema.Array(
  Schema.Literals(["model_manage", "process_start"]),
).check(Schema.isMaxLength(2), Schema.isUnique());
const userFields = {
  displayName: Schema.optionalKey(name),
  administrator: Schema.optionalKey(Schema.Boolean),
  permissions: Schema.optionalKey(permissions),
};

const problems = {
  "administrator-required": [
    403,
    "forbidden",
    "Administrator permission required",
  ],
  "role-reader-required": [
    403,
    "forbidden",
    "Administrator or modeling permission required",
  ],
  "user-not-found": [404, "user-not-found", "User not found"],
  "role-not-found": [404, "role-not-found", "Role not found"],
  "last-active-admin": [
    409,
    "last-active-admin",
    "The last active administrator must be retained",
  ],
  "invalid-username": [400, "invalid-username", "Invalid username"],
  "username-exists": [409, "username-exists", "Username is already in use"],
  "user-in-use": [409, "user-in-use", "User is referenced by process history"],
  "current-password-incorrect": [
    403,
    "invalid-credentials",
    "Current password is incorrect",
  ],
  "role-exists": [409, "role-exists", "Role key is already in use"],
  "role-in-use": [
    409,
    "role-in-use",
    "Role is referenced by users, models or task history",
  ],
} satisfies Record<AdministrationRejected["reason"], [number, string, string]>;

function adminProblem(
  error:
    | AdministrationRejected
    | SessionNotAuthenticated
    | PasswordFailure
    | StorageFailure,
): HttpProblem {
  switch (error._tag) {
    case "AdministrationRejected": {
      const [status, kind, title] = problems[error.reason];
      return new HttpProblem(status, kind, title);
    }
    case "SessionNotAuthenticated":
      return unauthorized();
    case "PasswordFailure":
      return toProblem(error.cause);
    default:
      return httpFailure(error);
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

function session(request: RequestContext) {
  return Effect.sync(() => request.session.actor);
}

export function registerAdminRoutes(
  app: Routes,
  transactions: TransactionService,
): void {
  const prefix = "/api/v1";
  const admin = makeAdministration(transactions);

  app.get<{ Querystring: PageQuery }>(`${prefix}/users`, (request) =>
    admin.listUsers(session(request)).pipe(
      Effect.mapError(adminProblem),
      Effect.flatMap((accounts) =>
        httpEffect(() =>
          paginate(
            "users",
            accounts.map(userView),
            ({ id }) => id,
            request.query,
          ),
        ),
      ),
      Effect.flatMap(jsonResponse),
    ),
  );

  app.post<{ Body: CreateUser }>(
    `${prefix}/users`,
    {
      schema: Schema.Struct({
        ...userFields,
        username: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(maxUsernameLength),
        ),
        password,
        roles: Schema.optionalKey(roles),
      }),
    },
    (request) =>
      admin.createUser(session(request), request.body).pipe(
        Effect.mapError(adminProblem),
        Effect.flatMap((account) =>
          jsonResponse(userView(account), {
            status: 201,
            headers: { Location: `${prefix}/users/${account.id}` },
          }),
        ),
      ),
  );

  app.get<{ Params: UserPath }>(`${prefix}/users/:userId`, (request) =>
    admin
      .getUser(session(request), request.params.userId)
      .pipe(
        Effect.mapError(adminProblem),
        Effect.map(userView),
        Effect.flatMap(jsonResponse),
      ),
  );

  app.patch<{ Params: UserPath; Body: UpdateUser }>(
    `${prefix}/users/:userId`,
    {
      schema: Schema.Struct({
        ...userFields,
        active: Schema.optionalKey(Schema.Boolean),
      }).check(Schema.isMinProperties(1)),
    },
    (request) =>
      admin
        .updateUser(session(request), request.params.userId, request.body)
        .pipe(
          Effect.mapError(adminProblem),
          Effect.map(userView),
          Effect.flatMap(jsonResponse),
        ),
  );

  app.delete<{ Params: UserPath }>(`${prefix}/users/:userId`, (request) =>
    admin
      .deleteUser(session(request), request.params.userId)
      .pipe(
        Effect.mapError(adminProblem),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
      ),
  );

  app.put<{ Params: UserPath; Body: { roles: readonly string[] } }>(
    `${prefix}/users/:userId/roles`,
    { schema: Schema.Struct({ roles }) },
    (request) =>
      admin
        .replaceRoles(
          session(request),
          request.params.userId,
          request.body.roles,
        )
        .pipe(
          Effect.mapError(adminProblem),
          Effect.map(userView),
          Effect.flatMap(jsonResponse),
        ),
  );

  app.post<{ Body: { currentPassword: string; newPassword: string } }>(
    `${prefix}/profile/password`,
    {
      schema: Schema.Struct({
        currentPassword: password,
        newPassword: password,
      }),
    },
    (request) =>
      admin
        .changePassword(
          session(request),
          request.body.currentPassword,
          request.body.newPassword,
        )
        .pipe(
          Effect.mapError(adminProblem),
          Effect.as(HttpServerResponse.empty({ status: 204 })),
        ),
  );

  app.post<{ Params: UserPath; Body: { newPassword: string } }>(
    `${prefix}/users/:userId/password`,
    { schema: Schema.Struct({ newPassword: password }) },
    (request) =>
      admin
        .resetPassword(
          session(request),
          request.params.userId,
          request.body.newPassword,
        )
        .pipe(
          Effect.mapError(adminProblem),
          Effect.as(HttpServerResponse.empty({ status: 204 })),
        ),
  );

  app.get<{ Querystring: PageQuery }>(`${prefix}/roles`, (request) =>
    admin.listRoles(session(request)).pipe(
      Effect.mapError(adminProblem),
      Effect.flatMap((roles) =>
        httpEffect(() =>
          paginate("roles", roles, ({ key }) => key, request.query),
        ),
      ),
      Effect.flatMap(jsonResponse),
    ),
  );

  app.get<{ Params: RolePath }>(`${prefix}/roles/:roleKey`, (request) =>
    admin
      .getRole(session(request), request.params.roleKey)
      .pipe(Effect.mapError(adminProblem), Effect.flatMap(jsonResponse)),
  );

  app.post<{ Body: Role }>(
    `${prefix}/roles`,
    { schema: Schema.Struct({ key, name }) },
    (request) =>
      admin.createRole(session(request), request.body).pipe(
        Effect.mapError(adminProblem),
        Effect.flatMap((role) =>
          jsonResponse(role, {
            status: 201,
            headers: { Location: `${prefix}/roles/${role.key}` },
          }),
        ),
      ),
  );

  app.patch<{ Params: RolePath; Body: { name: string } }>(
    `${prefix}/roles/:roleKey`,
    { schema: Schema.Struct({ name }) },
    (request) =>
      admin
        .renameRole(session(request), request.params.roleKey, request.body.name)
        .pipe(Effect.mapError(adminProblem), Effect.flatMap(jsonResponse)),
  );

  app.delete<{ Params: RolePath }>(`${prefix}/roles/:roleKey`, (request) =>
    admin
      .deleteRole(session(request), request.params.roleKey)
      .pipe(
        Effect.mapError(adminProblem),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
      ),
  );
}
