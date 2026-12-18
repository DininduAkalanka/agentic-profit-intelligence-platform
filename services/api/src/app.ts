import 'reflect-metadata';
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';

import { failure, ProblemFilter, sendProblem } from './common/problem.js';
import { TENANCY, TenantAccess, type TenantSettings } from './tenancy/access.js';
import { TenantController } from './tenancy/controller.js';
import { maxImportBytes } from './invoices/csv.js';
import { ManualInvoiceController } from './invoices/controller.js';
import { maxSourceBytes, sourceTypes } from '@profitguard/contracts/sources';
import { SOURCES } from './sources/token.js';
import type { SourceStore } from './sources/store.js';
import { JobController } from './jobs/controller.js';
import { WORKERS, type WorkerSecret } from './jobs/worker.js';
import { SCANS, ScanService } from './scans/service.js';
import type { ScanSettings } from './scans/scanner.js';
import { RETENTION, RetentionService, type RetentionSettings } from './sources/retention.js';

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

@Module({ controllers: [HealthController, TenantController, ManualInvoiceController, JobController] })
class AppModule {}

// Uploads stay off unless a private store is given (SOURCE_STORAGE_DIR in main.ts), and the internal worker routes
// unless a worker secret is (WORKER_TOKEN_FILE). Files are scanned only when a ClamAV daemon is given (CLAMD_ADDRESS),
// and deleted after a retention period only when one is given (SOURCE_RETENTION_DAYS).
export async function createApp(settings?: TenantSettings, store: SourceStore | null = null,
  worker: WorkerSecret = { hash: null }, scan: ScanSettings | null = null, retention: RetentionSettings = null): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ logger: false, bodyLimit: 64 * 1024, frameworkErrors: sendProblem });
  adapter.getInstance().addHook('onRequest', async (request, reply) => {
    if (request.url !== '/api/v1/health') reply.header('Cache-Control', 'private, no-store');
  });
  // Only this route takes a file. Refuse the rest, and anonymous callers, before reading up to 10 MiB.
  adapter.getInstance().addHook('preParsing', async request => {
    if (!/^(?:text\/csv|application\/pdf|image\/png|image\/jpeg)\b/i.test(request.headers['content-type'] ?? '')) return;
    if (request.method !== 'POST' || request.routeOptions.url !== '/api/v1/tenants/:tenantId/documents') throw failure(415, 'unsupported_media_type');
    if (!request.headers.authorization) throw failure(401, 'session_required');
  });
  adapter.getInstance().addContentTypeParser('text/csv', { parseAs: 'buffer', bodyLimit: maxImportBytes }, async (_request: unknown, body: Buffer) => body);
  adapter.getInstance().addContentTypeParser([...sourceTypes], { parseAs: 'buffer', bodyLimit: maxSourceBytes },
    async (_request: unknown, body: Buffer) => body);
  const module = { module: AppModule, providers: [{ provide: TENANCY, useValue: new TenantAccess(settings) }, { provide: SOURCES, useValue: { store } },
    { provide: WORKERS, useValue: worker }, { provide: SCANS, useValue: { scan } }, ScanService,
    { provide: RETENTION, useValue: { retention } }, RetentionService] };
  const app = await NestFactory.create<NestFastifyApplication>(module, adapter, {
    logger: false, abortOnError: false,
  });
  app.useGlobalFilters(new ProblemFilter());
  app.setGlobalPrefix('api/v1');
  return app;
}
