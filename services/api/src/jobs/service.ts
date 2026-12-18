import { createHash, randomBytes } from 'node:crypto';
import { leaseSeconds, type claimed, type failureInput, type leaseInput, type reserveInput, type resultInput } from '@profitguard/contracts/jobs';
import type { jobState, SourceType } from '@profitguard/contracts/sources';
import type { z } from 'zod';
import { failure, type TenantAccess } from '../tenancy/access.js';
import type { SourceStore } from '../sources/store.js';

type Lease = z.infer<typeof leaseInput>;
type State = z.infer<typeof jobState>;
// Only the hash of a lease token is stored. The token itself goes to the worker once and is never logged.
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export async function claimJob(access: TenantAccess): Promise<{ job: z.infer<typeof claimed> | null }> {
  const token = randomBytes(32).toString('base64url');
  const [row] = await access.internal(tx => tx.$queryRaw<{ job_id: string; lease_version: bigint; lease_until: Date; attempt: number;
    media_type: string }[]>`SELECT * FROM guard.claim_job(${hash(token)}::char(64), ${leaseSeconds}::int)`);
  if (!row) return { job: null };
  return { job: { jobId: row.job_id, leaseVersion: Number(row.lease_version), leaseToken: token, leaseUntil: row.lease_until.toISOString(),
    attempt: row.attempt, mediaType: row.media_type as SourceType, schemaVersion: 1 } };
}

export async function renewJob(access: TenantAccess, jobId: string, lease: Lease) {
  const [row] = await access.internal(tx => tx.$queryRaw<{ until: Date | null }[]>`
    SELECT guard.renew_job(${jobId}::uuid, ${lease.leaseVersion}::bigint, ${hash(lease.leaseToken)}::char(64), ${leaseSeconds}::int) AS until`);
  if (!row?.until) throw failure(409, 'lease_lost');
  return { leaseUntil: row.until.toISOString() };
}

// The leased job's file, read from private storage. The worker never learns where it is kept.
export async function readJobSource(access: TenantAccess, store: SourceStore | null, jobId: string, lease: Lease) {
  if (!store) throw failure(503, 'source_storage_unavailable');
  const [row] = await access.internal(tx => tx.$queryRaw<{ tenant_id: string; storage_key: string; media_type: string }[]>`
    SELECT * FROM guard.job_source(${jobId}::uuid, ${lease.leaseVersion}::bigint, ${hash(lease.leaseToken)}::char(64))`);
  if (!row) throw failure(409, 'lease_lost');
  try {
    return await store.read(row.tenant_id, row.storage_key);
  } catch {
    throw failure(503, 'source_unavailable');
  }
}

function outcome(result: string | undefined): { state: State } {
  if (result === 'stale') throw failure(409, 'lease_lost');
  if (result === 'conflict') throw failure(409, 'idempotency_conflict');
  const state = result?.startsWith('replay:') ? result.slice(7) : result;
  if (state !== 'queued' && state !== 'needs_review' && state !== 'failed') throw failure(500, 'internal_error');
  return { state };
}

// The parsed input has a fixed key order, so its JSON is a canonical payload for the replay digest.
export async function completeJob(access: TenantAccess, jobId: string, input: z.infer<typeof resultInput>) {
  const digest = hash(JSON.stringify([input.draft, input.evidence]));
  const [row] = await access.internal(tx => tx.$queryRaw<{ result: string }[]>`
    SELECT guard.complete_job(${jobId}::uuid, ${input.leaseVersion}::bigint, ${hash(input.leaseToken)}::char(64),
      ${input.operationId}::uuid, ${digest}::char(64), ${JSON.stringify(input.draft)}::jsonb, ${input.draft.invoiceNumber}::varchar,
      ${JSON.stringify(input.evidence)}::jsonb) AS result`);
  return outcome(row?.result);
}

// One model call's allowance, decided atomically in the database. A block also ends the lease (QUOTA-01).
export async function reserveTokens(access: TenantAccess, jobId: string, input: z.infer<typeof reserveInput>, dailyCap: number) {
  const [row] = await access.internal(tx => tx.$queryRaw<{ result: string }[]>`
    SELECT guard.reserve_tokens(${jobId}::uuid, ${input.leaseVersion}::bigint, ${hash(input.leaseToken)}::char(64),
      ${input.operationId}::uuid, ${input.tokens}::int, ${dailyCap}::int) AS result`);
  const result = row?.result.replace(/^replay:/, '');
  if (result === 'stale') throw failure(409, 'lease_lost');
  if (result === 'conflict') throw failure(409, 'idempotency_conflict');
  if (result === 'granted') return { outcome: 'granted' as const, tokens: input.tokens };
  if (result === 'blocked') return { outcome: 'quota_blocked' as const, tokens: 0 };
  throw failure(500, 'internal_error');
}

export async function failJob(access: TenantAccess, jobId: string, input: z.infer<typeof failureInput>) {
  const digest = hash(JSON.stringify([input.error, input.retryable]));
  const [row] = await access.internal(tx => tx.$queryRaw<{ result: string }[]>`
    SELECT guard.fail_job(${jobId}::uuid, ${input.leaseVersion}::bigint, ${hash(input.leaseToken)}::char(64),
      ${input.operationId}::uuid, ${digest}::char(64), ${input.error}::text, ${input.retryable}::boolean) AS result`);
  return outcome(row?.result);
}
