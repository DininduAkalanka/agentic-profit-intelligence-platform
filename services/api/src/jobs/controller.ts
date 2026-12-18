import type { FastifyReply } from 'fastify';
import { Body, Controller, HttpCode, Inject, Param, Post, Res, UseGuards } from '@nestjs/common';
import { failureInput, leaseInput, reserveInput, resultInput } from '@profitguard/contracts/jobs';
import { id } from '@profitguard/contracts/tenancy';
import type { z } from 'zod';
import { failure } from '../common/problem.js';
import { TENANCY, TenantAccess } from '../tenancy/access.js';
import { SOURCES } from '../sources/token.js';
import type { SourceStore } from '../sources/store.js';
import { claimJob, completeJob, failJob, readJobSource, renewJob, reserveTokens } from './service.js';
import { WORKERS, WorkerGuard, type WorkerSecret } from './worker.js';

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw failure(422, 'invalid_request');
  return parsed.data;
}

const jobId = (value: string) => parse(id, value).toLowerCase();

// Internal worker routes (docs/16). The public ingress never forwards /api/v1/internal, and without a configured
// worker secret every route here answers 404.
@UseGuards(WorkerGuard)
@Controller('internal/jobs')
export class JobController {
  constructor(@Inject(TENANCY) private readonly access: TenantAccess,
    @Inject(SOURCES) private readonly sources: { store: SourceStore | null },
    @Inject(WORKERS) private readonly worker: WorkerSecret) {}

  @Post('claim')
  @HttpCode(200)
  claim() {
    return claimJob(this.access);
  }

  @Post(':id/heartbeat')
  @HttpCode(200)
  heartbeat(@Param('id') job: string, @Body() input: unknown) {
    return renewJob(this.access, jobId(job), parse(leaseInput, input));
  }

  @Post(':id/source')
  @HttpCode(200)
  async source(@Param('id') job: string, @Body() input: unknown, @Res({ passthrough: true }) response: FastifyReply) {
    const bytes = await readJobSource(this.access, this.sources.store, jobId(job), parse(leaseInput, input));
    response.type('application/octet-stream').header('X-Content-Type-Options', 'nosniff');
    return bytes;
  }

  @Post(':id/reserve')
  @HttpCode(200)
  reserve(@Param('id') job: string, @Body() input: unknown) {
    return reserveTokens(this.access, jobId(job), parse(reserveInput, input), this.worker.tokensPerWorkspaceDay ?? 0);
  }

  @Post(':id/result')
  @HttpCode(200)
  result(@Param('id') job: string, @Body() input: unknown) {
    return completeJob(this.access, jobId(job), parse(resultInput, input));
  }

  @Post(':id/failure')
  @HttpCode(200)
  fail(@Param('id') job: string, @Body() input: unknown) {
    return failJob(this.access, jobId(job), parse(failureInput, input));
  }
}
