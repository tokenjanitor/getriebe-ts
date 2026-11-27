import type { IncomingMessage, ServerResponse } from "node:http";
import {
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from "@nestjs/common";
import {
  AccountAdministration,
  type CreateUser,
  type UpdateUser,
} from "../auth/admin.service.ts";
import { maxPasswordLength, maxUsernameLength } from "../auth/bootstrap.ts";
import type { Role } from "../auth/roles.ts";
import type { PageQuery } from "./pagination.ts";
import { endpoint, HttpTransport } from "./transport.ts";

type UserPath = { userId: string };
type RolePath = { roleKey: string };

const prefix = "/api/v1";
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

@Controller(prefix)
export class AdminController {
  constructor(
    @Inject(AccountAdministration)
    private readonly accounts: AccountAdministration,
    @Inject(HttpTransport) private readonly http: HttpTransport,
  ) {}

  private readonly users = endpoint<{ Querystring: PageQuery }>({}, (request) =>
    this.accounts.listUsers(request.session.actor, request.query),
  );

  private readonly newUser = endpoint<{ Body: CreateUser }>(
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
      const user = await this.accounts.createUser(
        request.session.actor,
        request.body,
      );
      reply.code(201).header("Location", `${prefix}/users/${user.id}`);
      return user;
    },
  );

  private readonly user = endpoint<{ Params: UserPath }>({}, (request) =>
    this.accounts.getUser(request.session.actor, request.params.userId),
  );

  private readonly userUpdate = endpoint<{
    Params: UserPath;
    Body: UpdateUser;
  }>({ schema: bodySchema({ ...userFields, active: flag }) }, (request) =>
    this.accounts.updateUser(
      request.session.actor,
      request.params.userId,
      request.body,
    ),
  );

  private readonly userDeletion = endpoint<{ Params: UserPath }>(
    {},
    async (request, reply) => {
      await this.accounts.deleteUser(
        request.session.actor,
        request.params.userId,
      );
      reply.code(204).send();
    },
  );

  private readonly userRoles = endpoint<{
    Params: UserPath;
    Body: { roles: string[] };
  }>({ schema: bodySchema({ roles }, ["roles"]) }, (request) =>
    this.accounts.setUserRoles(
      request.session.actor,
      request.params.userId,
      request.body.roles,
    ),
  );

  private readonly passwordChange = endpoint<{
    Body: { currentPassword: string; newPassword: string };
  }>(
    {
      schema: bodySchema({ currentPassword: password, newPassword: password }, [
        "currentPassword",
        "newPassword",
      ]),
    },
    async (request, reply) => {
      await this.accounts.changePassword(
        request.session.actor,
        request.body.currentPassword,
        request.body.newPassword,
      );
      reply.code(204).send();
    },
  );

  private readonly passwordReset = endpoint<{
    Params: UserPath;
    Body: { newPassword: string };
  }>(
    { schema: bodySchema({ newPassword: password }, ["newPassword"]) },
    async (request, reply) => {
      await this.accounts.resetPassword(
        request.session.actor,
        request.params.userId,
        request.body.newPassword,
      );
      reply.code(204).send();
    },
  );

  private readonly roles = endpoint<{ Querystring: PageQuery }>({}, (request) =>
    this.accounts.listRoles(request.session.actor, request.query),
  );

  private readonly role = endpoint<{ Params: RolePath }>({}, (request) =>
    this.accounts.getRole(request.session.actor, request.params.roleKey),
  );

  private readonly newRole = endpoint<{ Body: Role }>(
    { schema: bodySchema({ key, name }, ["key", "name"]) },
    async (request, reply) => {
      const role = await this.accounts.createRole(
        request.session.actor,
        request.body,
      );
      reply.code(201).header("Location", `${prefix}/roles/${role.key}`);
      return role;
    },
  );

  private readonly roleRename = endpoint<{
    Params: RolePath;
    Body: { name: string };
  }>({ schema: bodySchema({ name }, ["name"]) }, (request) =>
    this.accounts.renameRole(
      request.session.actor,
      request.params.roleKey,
      request.body.name,
    ),
  );

  private readonly roleDeletion = endpoint<{ Params: RolePath }>(
    {},
    async (request, reply) => {
      await this.accounts.deleteRole(
        request.session.actor,
        request.params.roleKey,
      );
      reply.code(204).send();
    },
  );

  @Get("/users")
  getUsers(@Req() incoming: IncomingMessage, @Res() outgoing: ServerResponse) {
    return this.http.run(this.users, incoming, outgoing, {});
  }

  @Post("/users")
  postUsers(@Req() incoming: IncomingMessage, @Res() outgoing: ServerResponse) {
    return this.http.run(this.newUser, incoming, outgoing, {});
  }

  @Get("/users/:userId")
  getUsersByUserId(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: UserPath,
  ) {
    return this.http.run(this.user, incoming, outgoing, params);
  }

  @Patch("/users/:userId")
  patchUsersByUserId(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: UserPath,
  ) {
    return this.http.run(this.userUpdate, incoming, outgoing, params);
  }

  @Delete("/users/:userId")
  deleteUsersByUserId(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: UserPath,
  ) {
    return this.http.run(this.userDeletion, incoming, outgoing, params);
  }

  @Put("/users/:userId/roles")
  putUsersByUserIdRoles(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: UserPath,
  ) {
    return this.http.run(this.userRoles, incoming, outgoing, params);
  }

  @Post("/profile/password")
  postProfilePassword(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
  ) {
    return this.http.run(this.passwordChange, incoming, outgoing, {});
  }

  @Post("/users/:userId/password")
  postUsersByUserIdPassword(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: UserPath,
  ) {
    return this.http.run(this.passwordReset, incoming, outgoing, params);
  }

  @Get("/roles")
  getRoles(@Req() incoming: IncomingMessage, @Res() outgoing: ServerResponse) {
    return this.http.run(this.roles, incoming, outgoing, {});
  }

  @Get("/roles/:roleKey")
  getRolesByRoleKey(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: RolePath,
  ) {
    return this.http.run(this.role, incoming, outgoing, params);
  }

  @Post("/roles")
  postRoles(@Req() incoming: IncomingMessage, @Res() outgoing: ServerResponse) {
    return this.http.run(this.newRole, incoming, outgoing, {});
  }

  @Patch("/roles/:roleKey")
  patchRolesByRoleKey(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: RolePath,
  ) {
    return this.http.run(this.roleRename, incoming, outgoing, params);
  }

  @Delete("/roles/:roleKey")
  deleteRolesByRoleKey(
    @Req() incoming: IncomingMessage,
    @Res() outgoing: ServerResponse,
    @Param() params: RolePath,
  ) {
    return this.http.run(this.roleDeletion, incoming, outgoing, params);
  }
}
