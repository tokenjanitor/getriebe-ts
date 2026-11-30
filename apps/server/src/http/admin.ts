import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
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
import {
  apiIdentifier,
  BrowserGuard,
  browserHandler,
  jsonSuccess,
  pageOf,
  pageQuery,
  problem,
} from "./api-support.ts";
import { type PageQuery, paginate } from "./pagination.ts";
import {
  HttpProblem,
  httpEffect,
  httpFailure,
  toProblem,
  unauthorized,
} from "./problems.ts";
import type { RequestContext } from "./transport.ts";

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

const createUserBody = Schema.Struct({
  ...userFields,
  username: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxUsernameLength),
  ),
  password,
  roles: Schema.optionalKey(roles),
});
const updateUserBody = Schema.Struct({
  ...userFields,
  active: Schema.optionalKey(Schema.Boolean),
}).check(Schema.isMinProperties(1));
const replaceRolesBody = Schema.Struct({ roles });
const changePasswordBody = Schema.Struct({
  currentPassword: password,
  newPassword: password,
});
const resetPasswordBody = Schema.Struct({ newPassword: password });
const createRoleBody = Schema.Struct({ key, name });
const renameRoleBody = Schema.Struct({ name });

const user = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  displayName: Schema.String,
  active: Schema.Boolean,
  roles: Schema.Array(Schema.String),
  permissions: Schema.Array(
    Schema.Literals(["admin", "model_manage", "process_start"]),
  ),
  administrator: Schema.Boolean,
});
const role = Schema.Struct({ key: Schema.String, name: Schema.String });
const users = jsonSuccess(pageOf(user));
const roleList = jsonSuccess(pageOf(role));
const userResponse = jsonSuccess(user);
const roleResponse = jsonSuccess(role);
const createdUser = HttpApiSchema.WithHeaders(jsonSuccess(user, 201), {
  location: Schema.String,
});
const createdRole = HttpApiSchema.WithHeaders(jsonSuccess(role, 201), {
  location: Schema.String,
});
const userPath = { userId: Schema.String };
const rolePath = { roleKey: Schema.String };

const prefix = "/api/v1";
const authenticatedErrors = [problem(401), problem(409), problem(503)] as const;
const errorsWithNotFound = [...authenticatedErrors, problem(404)] as const;

export const adminGroup = HttpApiGroup.make("administration")
  .add(
    HttpApiEndpoint.get("listUsers", "/users", {
      error: authenticatedErrors,
      query: pageQuery,
      success: users,
    }).annotate(OpenApi.Summary, "List accounts"),
    HttpApiEndpoint.post("createUser", "/users", {
      error: errorsWithNotFound,
      payload: createUserBody,
      success: createdUser,
    }).annotate(OpenApi.Summary, "Create an account"),
    HttpApiEndpoint.get("getUser", "/users/:userId", {
      error: errorsWithNotFound,
      params: userPath,
      success: userResponse,
    }).annotate(OpenApi.Summary, "Get an account"),
    HttpApiEndpoint.patch("updateUser", "/users/:userId", {
      error: errorsWithNotFound,
      params: userPath,
      payload: updateUserBody,
      success: userResponse,
    }).annotate(OpenApi.Summary, "Update an account"),
    HttpApiEndpoint.delete("deleteUser", "/users/:userId", {
      error: errorsWithNotFound,
      params: userPath,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Delete an account",
        description:
          "An account referenced by process or task history must be deactivated instead. The last active administrator cannot be deleted.",
      }),
    ),
    HttpApiEndpoint.put("replaceRoles", "/users/:userId/roles", {
      error: errorsWithNotFound,
      params: userPath,
      payload: replaceRolesBody,
      success: userResponse,
    }).annotate(OpenApi.Summary, "Replace an account’s role memberships"),
    HttpApiEndpoint.post("changePassword", "/profile/password", {
      error: authenticatedErrors,
      payload: changePasswordBody,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Change the current account’s password",
        description:
          "The server revokes the account’s existing sessions after the change. Sign in again with the new password.",
      }),
    ),
    HttpApiEndpoint.post("resetPassword", "/users/:userId/password", {
      error: errorsWithNotFound,
      params: userPath,
      payload: resetPasswordBody,
      success: HttpApiSchema.NoContent,
    }).annotate(OpenApi.Summary, "Reset another account’s password"),
    HttpApiEndpoint.get("listRoles", "/roles", {
      error: authenticatedErrors,
      query: pageQuery,
      success: roleList,
    }).annotate(OpenApi.Summary, "List roles"),
    HttpApiEndpoint.get("getRole", "/roles/:roleKey", {
      error: errorsWithNotFound,
      params: rolePath,
      success: roleResponse,
    }).annotate(OpenApi.Summary, "Get a role"),
    HttpApiEndpoint.post("createRole", "/roles", {
      error: authenticatedErrors,
      payload: createRoleBody,
      success: createdRole,
    }).annotate(OpenApi.Summary, "Create a role"),
    HttpApiEndpoint.patch("renameRole", "/roles/:roleKey", {
      error: errorsWithNotFound,
      params: rolePath,
      payload: renameRoleBody,
      success: roleResponse,
    }).annotate(OpenApi.Summary, "Rename a role without changing its key"),
    HttpApiEndpoint.delete("deleteRole", "/roles/:roleKey", {
      error: errorsWithNotFound,
      params: rolePath,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Delete an unused role",
        description:
          "A role referenced by an account, model version, or task history cannot be deleted.",
      }),
    ),
  )
  .prefix(prefix)
  .middleware(BrowserGuard)
  .annotate(
    OpenApi.Description,
    "Account and role administration requires `admin`. An account can change its own password. Listing or reading roles requires `admin` or `model_manage`.",
  );

const api = HttpApi.make(apiIdentifier).add(adminGroup);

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

export function adminHandlers(transactions: TransactionService) {
  const admin = makeAdministration(transactions);
  return HttpApiBuilder.group(api, "administration", (group) =>
    group
      .handle(
        "listUsers",
        browserHandler((request: RequestContext<{ Querystring: PageQuery }>) =>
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
          ),
        ),
      )
      .handleRaw(
        "createUser",
        browserHandler(
          (request: RequestContext<{ Body: CreateUser }>) =>
            admin.createUser(session(request), request.body).pipe(
              Effect.mapError(adminProblem),
              Effect.map((account) =>
                HttpApiSchema.withHeaders({
                  body: userView(account),
                  headers: { location: `${prefix}/users/${account.id}` },
                }),
              ),
            ),
          { schema: createUserBody },
        ),
      )
      .handle(
        "getUser",
        browserHandler((request: RequestContext<{ Params: UserPath }>) =>
          admin
            .getUser(session(request), request.params.userId)
            .pipe(Effect.mapError(adminProblem), Effect.map(userView)),
        ),
      )
      .handleRaw(
        "updateUser",
        browserHandler(
          (request: RequestContext<{ Params: UserPath; Body: UpdateUser }>) =>
            admin
              .updateUser(session(request), request.params.userId, request.body)
              .pipe(Effect.mapError(adminProblem), Effect.map(userView)),
          { schema: updateUserBody },
        ),
      )
      .handleRaw(
        "deleteUser",
        browserHandler((request: RequestContext<{ Params: UserPath }>) =>
          admin
            .deleteUser(session(request), request.params.userId)
            .pipe(Effect.mapError(adminProblem)),
        ),
      )
      .handleRaw(
        "replaceRoles",
        browserHandler(
          (
            request: RequestContext<{
              Params: UserPath;
              Body: typeof replaceRolesBody.Type;
            }>,
          ) =>
            admin
              .replaceRoles(
                session(request),
                request.params.userId,
                request.body.roles,
              )
              .pipe(Effect.mapError(adminProblem), Effect.map(userView)),
          { schema: replaceRolesBody },
        ),
      )
      .handleRaw(
        "changePassword",
        browserHandler(
          (request: RequestContext<{ Body: typeof changePasswordBody.Type }>) =>
            admin
              .changePassword(
                session(request),
                request.body.currentPassword,
                request.body.newPassword,
              )
              .pipe(Effect.mapError(adminProblem)),
          { schema: changePasswordBody },
        ),
      )
      .handleRaw(
        "resetPassword",
        browserHandler(
          (
            request: RequestContext<{
              Params: UserPath;
              Body: typeof resetPasswordBody.Type;
            }>,
          ) =>
            admin
              .resetPassword(
                session(request),
                request.params.userId,
                request.body.newPassword,
              )
              .pipe(Effect.mapError(adminProblem)),
          { schema: resetPasswordBody },
        ),
      )
      .handle(
        "listRoles",
        browserHandler((request: RequestContext<{ Querystring: PageQuery }>) =>
          admin.listRoles(session(request)).pipe(
            Effect.mapError(adminProblem),
            Effect.flatMap((roles) =>
              httpEffect(() =>
                paginate("roles", roles, ({ key }) => key, request.query),
              ),
            ),
          ),
        ),
      )
      .handle(
        "getRole",
        browserHandler((request: RequestContext<{ Params: RolePath }>) =>
          admin
            .getRole(session(request), request.params.roleKey)
            .pipe(Effect.mapError(adminProblem)),
        ),
      )
      .handleRaw(
        "createRole",
        browserHandler(
          (request: RequestContext<{ Body: Role }>) =>
            admin.createRole(session(request), request.body).pipe(
              Effect.mapError(adminProblem),
              Effect.map((role) =>
                HttpApiSchema.withHeaders({
                  body: role,
                  headers: { location: `${prefix}/roles/${role.key}` },
                }),
              ),
            ),
          { schema: createRoleBody },
        ),
      )
      .handleRaw(
        "renameRole",
        browserHandler(
          (
            request: RequestContext<{
              Params: RolePath;
              Body: typeof renameRoleBody.Type;
            }>,
          ) =>
            admin
              .renameRole(
                session(request),
                request.params.roleKey,
                request.body.name,
              )
              .pipe(Effect.mapError(adminProblem)),
          { schema: renameRoleBody },
        ),
      )
      .handleRaw(
        "deleteRole",
        browserHandler((request: RequestContext<{ Params: RolePath }>) =>
          admin
            .deleteRole(session(request), request.params.roleKey)
            .pipe(Effect.mapError(adminProblem)),
        ),
      ),
  );
}
