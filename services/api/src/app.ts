import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';

import { TENANCY, TenantAccess, type TenantSettings } from './tenancy/access.js';
import { TenantController } from './tenancy/controller.js';
import { ManualInvoiceController } from './invoices/controller.js';

@Controller('health')
class HealthController {
  @Get()
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}

@Module({ controllers: [HealthController, TenantController, ManualInvoiceController] })
class AppModule {}

export async function createApp(settings?: TenantSettings): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ logger: false, bodyLimit: 64 * 1024 });
  adapter.getInstance().addHook('onRequest', async (request, reply) => {
    if (request.url !== '/api/v1/health') reply.header('Cache-Control', 'private, no-store');
  });
  const module = { module: AppModule, providers: [{ provide: TENANCY, useValue: new TenantAccess(settings) }] };
  const app = await NestFactory.create<NestFastifyApplication>(module, adapter, {
    logger: false,
  });
  app.setGlobalPrefix('api/v1');
  return app;
}
