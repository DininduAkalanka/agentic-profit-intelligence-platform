import 'reflect-metadata';
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';

import { ProblemFilter, sendProblem } from './common/problem.js';
import { TENANCY, TenantAccess, type TenantSettings } from './tenancy/access.js';
import { TenantController } from './tenancy/controller.js';
import { ManualInvoiceController } from './invoices/controller.js';

@Controller('health')
class HealthController {
  constructor(@Inject(TENANCY) private readonly access: TenantAccess) {}

  @Get()
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(): Promise<{ status: 'ready' }> {
    await this.access.ready();
    return { status: 'ready' };
  }
}

@Module({ controllers: [HealthController, TenantController, ManualInvoiceController] })
class AppModule {}

export async function createApp(settings?: TenantSettings): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ logger: false, bodyLimit: 64 * 1024, frameworkErrors: sendProblem });
  adapter.getInstance().addHook('onRequest', async (request, reply) => {
    if (request.url !== '/api/v1/health') reply.header('Cache-Control', 'private, no-store');
  });
  const module = { module: AppModule, providers: [{ provide: TENANCY, useValue: new TenantAccess(settings) }] };
  const app = await NestFactory.create<NestFastifyApplication>(module, adapter, {
    logger: false, abortOnError: false,
  });
  app.useGlobalFilters(new ProblemFilter());
  app.setGlobalPrefix('api/v1');
  return app;
}
