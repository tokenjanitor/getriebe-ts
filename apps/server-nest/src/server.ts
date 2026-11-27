import "reflect-metadata";
import { Global, Module } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { type NestNodeApplication, NodeAdapter } from "@nestjs/platform-node";
import { AccountAdministration } from "./auth/admin.service.ts";
import { SessionAuthentication } from "./auth/identity.ts";
import { AdminController } from "./http/admin.ts";
import { AdminProblemsController } from "./http/admin-problems.ts";
import { AuthController } from "./http/auth.ts";
import { BrowserSessionGuard } from "./http/browser-session-guard.ts";
import { InfrastructureController } from "./http/infra.ts";
import { InstancesController } from "./http/instances.ts";
import { ModelsController } from "./http/models.ts";
import { ProblemFilter } from "./http/problems.ts";
import { ServiceTasksController } from "./http/service-tasks.ts";
import { isLoopback } from "./http/sessions.ts";
import { HttpTransport } from "./http/transport.ts";
import { WorklistController } from "./http/worklist.ts";
import { InstancesService } from "./instances/service.ts";
import { ModelsService } from "./models/service.ts";
import { createRuntime, type ServerOptions } from "./runtime.ts";
import { serverRuntime } from "./runtime-token.ts";
import { AdminProblemsService } from "./services/admin-problems.ts";
import { ServiceTasksService } from "./services/application.ts";
import { WorklistService } from "./worklist/application.ts";

export type { ServerOptions, StorageOptions } from "./runtime.ts";

@Global()
@Module({
  controllers: [InfrastructureController],
  exports: [HttpTransport],
  providers: [
    BrowserSessionGuard,
    HttpTransport,
    { provide: APP_GUARD, useExisting: BrowserSessionGuard },
  ],
})
class InfrastructureModule {}

@Module({
  controllers: [AuthController, AdminController, AdminProblemsController],
  providers: [
    SessionAuthentication,
    AccountAdministration,
    AdminProblemsService,
  ],
})
class AccountsModule {}

@Module({ controllers: [ModelsController], providers: [ModelsService] })
class ModelsModule {}

@Module({
  controllers: [
    InstancesController,
    WorklistController,
    ServiceTasksController,
  ],
  providers: [InstancesService, WorklistService, ServiceTasksService],
})
class ExecutionModule {}

@Module({
  imports: [
    InfrastructureModule,
    AccountsModule,
    ModelsModule,
    ExecutionModule,
  ],
})
class ApplicationModule {}

export async function createServer(options: ServerOptions = {}) {
  const runtime = await createRuntime(options);
  let app: NestNodeApplication | undefined;
  try {
    app = await NestFactory.create<NestNodeApplication>(
      {
        module: ApplicationModule,
        global: true,
        providers: [{ provide: serverRuntime, useValue: runtime }],
        exports: [serverRuntime],
      },
      new NodeAdapter({
        trustProxy: options.secureCookies === true ? isLoopback : false,
      }),
      { bodyParser: false, logger: false, abortOnError: false },
    );
    app.useGlobalFilters(new ProblemFilter());
    await app.init();
    runtime.runner.wake();
  } catch (error) {
    try {
      await app?.close();
    } finally {
      await runtime.onApplicationShutdown();
    }
    throw error;
  }
  return app;
}
