import type { FastifyReply } from 'fastify';
import { importInvoices } from './import.js';
import type { z } from 'zod';
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { manualRequestSchema } from '@profitguard/contracts';
import { amendment, decision, distinctInput, draftSave, exportPagination, importQuery, packCreate, packPagination, productCreate, reviewPagination, supplierCreate } from '@profitguard/contracts/manual-review';
import { dashboardQuery } from '@profitguard/contracts/dashboard';
import { alertDecision, alertQuery, priceQuery } from '@profitguard/contracts/prices';
import { id } from '@profitguard/contracts/tenancy';
import { sourceType } from '@profitguard/contracts/sources';
import { receiveSource } from '../sources/intake.js';
import { SOURCES } from '../sources/token.js';
import type { SourceStore } from '../sources/store.js';
import { failure, TENANCY, TenantAccess } from '../tenancy/access.js';
import { Actor, SessionGuard } from '../tenancy/guard.js';
import type { Identity } from '../tenancy/session.js';
import { Prisma } from '../generated/prisma/client.js';
import { exportInvoices } from './export.js';
import { decideAlert, listAlerts } from './alerts.js';
import { readDashboard } from './dashboard.js';
import { createPack, listPacks } from './packs.js';
import { listPrices } from './prices.js';
import { amendInvoice, createDocument, decideDocument, listDocuments, markDistinct, readDocument, requireReviewer, saveDocument } from './review.js';

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw failure(422, 'invalid_request');
  return parsed.data;
}

async function uniqueName<T>(code: string, create: () => Promise<T>) {
  try {
    return await create();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw failure(409, code);
    throw error;
  }
}

const tenantId = (value: string) => parse(id, value).toLowerCase();

@UseGuards(SessionGuard)
@Controller('tenants/:tenantId')
export class ManualInvoiceController {
  constructor(@Inject(TENANCY) private readonly access: TenantAccess,
    @Inject(SOURCES) private readonly sources: { store: SourceStore | null }) {}

  @Get('exports/invoices')
  async exportApproved(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() query: unknown,
    @Res({ passthrough: true }) response: FastifyReply) {
    const scope = tenantId(tenant);
    const page = await this.access.transact(actor, scope, tx => {
      const { after, limit } = parse(exportPagination, query);
      return exportInvoices(tx, scope, after, limit === undefined ? 100 : Number(limit));
    });
    response.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="approved-invoices.csv"')
      .header('X-Content-Type-Options', 'nosniff');
    if (page.next) response.header('X-Next-Cursor', page.next);
    return page.csv;
  }

  @Get('documents')
  list(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() query: unknown) {
    const { after } = parse(reviewPagination, query);
    const scope = tenantId(tenant);
    return this.access.transact(actor, scope, tx => listDocuments(tx, scope, after));
  }

  @Post('documents')
  async create(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Body() input: unknown,
    @Headers('idempotency-key') key: unknown, @Headers('content-type') contentType: unknown, @Query() query: unknown,
    @Res({ passthrough: true }) response: FastifyReply) {
    const scope = tenantId(tenant);
    const fileType = sourceType.safeParse(String(contentType ?? '').split(';')[0]!.trim().toLowerCase());
    if (fileType.success && Buffer.isBuffer(input)) {
      // Accepted, not processed: the file waits for a virus scan before the job can read it.
      const received = await receiveSource(this.access, this.sources.store, actor, scope, parse(id, key).toLowerCase(), fileType.data, input);
      response.code(202);
      return received.value;
    }
    if (Buffer.isBuffer(input)) {
      const { repeat } = parse(importQuery, query);
      const importKey = parse(id, key).toLowerCase();
      const imported = await this.access.transact(actor, scope,
        tx => importInvoices(tx, scope, importKey, input, repeat === 'true'), { timeout: 20_000 });
      response.code(imported.replay ? 200 : 201);
      return imported.value;
    }
    parse(manualRequestSchema, input);
    const normalizedKey = parse(id, key).toLowerCase();
    const result = await this.access.transact(actor, scope, tx => createDocument(tx, scope, normalizedKey));
    response.code(result.replay ? 200 : 201);
    return result.value;
  }

  @Get('documents/:id/draft')
  read(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('id') document: string) {
    const scope = tenantId(tenant);
    return this.access.transact(actor, scope, tx => readDocument(tx, scope, parse(id, document)));
  }

  @Put('documents/:id/draft')
  save(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('id') document: string, @Body() input: unknown) {
    const scope = tenantId(tenant);
    return this.access.transact(actor, scope, tx => saveDocument(tx, scope, parse(id, document), parse(draftSave, input)));
  }

  @Post('documents/:id/approve')
  @HttpCode(200)
  approve(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('id') document: string, @Body() input: unknown,
    @Headers('idempotency-key') key: unknown) {
    return this.decide(actor, tenant, document, key, input, 'approve');
  }

  @Post('documents/:id/reject')
  @HttpCode(200)
  reject(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('id') document: string, @Body() input: unknown,
    @Headers('idempotency-key') key: unknown) {
    return this.decide(actor, tenant, document, key, input, 'reject');
  }

  @Post('documents/:id/distinct')
  @HttpCode(200)
  distinct(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('id') document: string, @Body() input: unknown,
    @Headers('idempotency-key') key: unknown) {
    const scope = tenantId(tenant);
    return this.access.transact(actor, scope, tx =>
      markDistinct(tx, scope, tenantId(document), parse(id, key).toLowerCase(), parse(distinctInput, input)));
  }

  private decide(actor: Identity, tenant: string, document: string, key: unknown, input: unknown, operation: 'approve' | 'reject') {
    const scope = tenantId(tenant);
    return this.access.transact(actor, scope, tx =>
      decideDocument(tx, scope, tenantId(document), parse(id, key).toLowerCase(), operation, parse(decision, input)));
  }

  @Post('invoices/:id/amend')
  @HttpCode(200)
  amend(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('id') invoice: string, @Body() input: unknown,
    @Headers('idempotency-key') key: unknown) {
    const scope = tenantId(tenant);
    return this.access.transact(actor, scope, tx =>
      amendInvoice(tx, scope, tenantId(invoice), parse(id, key).toLowerCase(), parse(amendment, input)));
  }

  @Post('suppliers')
  addSupplier(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Body() input: unknown) {
    const scope = tenantId(tenant);
    const { name } = parse(supplierCreate, input);
    return this.access.transact(actor, scope, async tx => {
      await requireReviewer(tx, true);
      return uniqueName('duplicate_supplier', () =>
        tx.supplier.create({ data: { tenantId: scope, name }, select: { id: true, name: true } }));
    });
  }

  @Get('products')
  products(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() query: unknown) {
    const scope = tenantId(tenant);
    const { after } = parse(reviewPagination, query);
    return this.access.transact(actor, scope, async tx => {
      const products = await tx.product.findMany({ where: { tenantId: scope, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' }, take: 101, select: { id: true, name: true, baseUnit: true } });
      return { items: products.slice(0, 100), nextCursor: products.length > 100 ? products[99]!.id : null };
    });
  }

  @Get('price-observations')
  prices(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() query: unknown) {
    const scope = tenantId(tenant);
    const filter = parse(priceQuery, query);
    return this.access.transact(actor, scope, tx => listPrices(tx, scope, filter));
  }

  @Get('dashboard')
  dashboard(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() query: unknown) {
    const scope = tenantId(tenant);
    const filter = parse(dashboardQuery, query);
    return this.access.transact(actor, scope, tx => readDashboard(tx, scope, filter));
  }

  @Get('alerts')
  alerts(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() query: unknown) {
    const scope = tenantId(tenant);
    const filter = parse(alertQuery, query);
    return this.access.transact(actor, scope, tx => listAlerts(tx, scope, filter));
  }

  @Patch('alerts/:id')
  decideOnAlert(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('id') alert: string, @Body() input: unknown) {
    const scope = tenantId(tenant);
    return this.access.transact(actor, scope, tx => decideAlert(tx, scope, tenantId(alert), parse(alertDecision, input)));
  }

  @Get('unit-mappings')
  packs(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() query: unknown) {
    const scope = tenantId(tenant);
    const { after, supplierId } = parse(packPagination, query);
    return this.access.transact(actor, scope, tx => listPacks(tx, scope, supplierId, after));
  }

  @Post('unit-mappings')
  addPack(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Body() input: unknown) {
    const scope = tenantId(tenant);
    const data = parse(packCreate, input);
    return this.access.transact(actor, scope, tx => createPack(tx, data));
  }

  @Post('products')
  addProduct(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Body() input: unknown) {
    const scope = tenantId(tenant);
    const data = parse(productCreate, input);
    return this.access.transact(actor, scope, async tx => {
      await requireReviewer(tx, true);
      return uniqueName('duplicate_product', () =>
        tx.product.create({ data: { tenantId: scope, ...data }, select: { id: true, name: true, baseUnit: true } }));
    });
  }
}
