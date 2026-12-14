import { readFileSync } from 'node:fs';
import { HttpException, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import type { JSONWebKeySet } from 'jose';
import { errorCode } from '../common/log.js';
import { failure } from '../common/problem.js';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { sessionVerifier, type Identity } from './session.js';

export type TenantSettings = { databaseUrl: string; issuer: string; audience: string; jwks: JSONWebKeySet; poolSize?: number };
export const TENANCY = Symbol('TENANCY');
export { failure };

const readinessWindow = 1000;
const connectionFaults = new Set(['P1000', 'P1001', 'P1002', 'P1003', 'P1008', 'P1011', 'P1017', 'P2024', 'P2028', 'P2034', 'P2037']);
// SQLSTATE classes: connection, authorization, rollback (deadlock, serialization), resources, lock or statement timeout, shutdown.
const passingState = /^(?:08|28|3D|40|53)...$|^55P03$|^57...$/;

// Only a fault that retrying cannot fix counts as permanent. Anything unrecognized stays retryable and claims no success.
function permanent(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const code = errorCode(error) ?? '';
    return !connectionFaults.has(error.code) && !passingState.test(code);
  }
  return error instanceof Prisma.PrismaClientValidationError || error instanceof TypeError || error instanceof RangeError
    || error instanceof ReferenceError;
}

function accessFailure(error: unknown) {
  if (error instanceof HttpException) return error;
  return permanent(error) ? failure(500, 'internal_error', error) : failure(503, 'database_unavailable', error);
}

async function requireSafeRole(tx: Prisma.TransactionClient) {
  const [role] = await tx.$queryRaw<{ safe: boolean }[]>`
    SELECT (session_user = current_user AND rolname = 'profitguard_app' AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
        AND NOT has_schema_privilege(current_user,'public','CREATE')
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
        AND NOT EXISTS (SELECT FROM pg_class WHERE relowner = r.oid AND relkind IN ('r','p'))
      ) AS safe FROM pg_roles r WHERE rolname = current_user`;
  if (!role?.safe) throw failure(503, 'unsafe_database_role');
}

export function settingsFromEnv(env: NodeJS.ProcessEnv): TenantSettings | undefined {
  const { AUTH_ISSUER: issuer, AUTH_AUDIENCE: audience } = env;
  const databaseUrl = env.DATABASE_URL_FILE ? readFileSync(env.DATABASE_URL_FILE, 'utf8').trim() : env.DATABASE_URL;
  const keys = env.AUTH_PUBLIC_JWKS_FILE ? readFileSync(env.AUTH_PUBLIC_JWKS_FILE, 'utf8') : env.AUTH_PUBLIC_JWKS;
  if (![databaseUrl, issuer, audience, keys].some(Boolean)) return undefined;
  if (!databaseUrl || !issuer || !audience || !keys) throw Object.assign(new Error('Incomplete tenant configuration'), { code: 'incomplete_tenant_configuration' });
  return { databaseUrl, issuer, audience, jwks: JSON.parse(keys) };
}

export class TenantAccess implements OnModuleDestroy {
  private readonly client?: PrismaClient;
  private readonly verify?: ReturnType<typeof sessionVerifier>;
  private readiness?: { until: number; result: Promise<void> };

  constructor(settings?: TenantSettings, adapter?: PrismaPg) {
    if (settings) {
      this.verify = sessionVerifier(settings.issuer, settings.audience, settings.jwks);
      this.client = new PrismaClient({ adapter: adapter ?? new PrismaPg({ connectionString: settings.databaseUrl,
        max: settings.poolSize ?? 8, connectionTimeoutMillis: 4000 }) });
    }
  }

  async authenticate(authorization?: string): Promise<Identity> {
    if (!authorization) throw failure(401, 'session_required');
    if (!this.verify) throw failure(503, 'identity_unavailable');
    try { return await this.verify(authorization); } catch { throw failure(401, 'invalid_session'); }
  }

  async transact<T>(identity: Identity, tenant: string | null,
    work: (tx: Prisma.TransactionClient) => Promise<T>, options: { timeout?: number } = {}): Promise<T> {
    if (!this.client) throw failure(503, 'database_unavailable');
    try {
      return await this.client.$transaction(async tx => {
        await requireSafeRole(tx);
        await tx.$queryRaw`SELECT set_config('profitguard.issuer',${identity.issuer},true),
          set_config('profitguard.subject',${identity.subject},true), set_config('profitguard.tenant',${tenant ?? ''},true),
          set_config('profitguard.email',${identity.verifiedEmail},true)`;
        if (tenant) {
          const member = await tx.membership.findFirst({ where: { tenantId: tenant, issuer: identity.issuer, subject: identity.subject, active: true }, select: { id: true } });
          if (!member) throw failure(404, 'workspace_unavailable');
        }
        return work(tx);
      }, { isolationLevel: 'ReadCommitted', ...options });
    } catch (error) {
      throw accessFailure(error);
    }
  }

  // For the internal worker routes: the restricted role with no session or workspace. RLS shows nothing here, so
  // only the reviewed guard.*_job functions can reach a job, and only through its lease.
  async internal<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if (!this.client) throw failure(503, 'database_unavailable');
    try {
      return await this.client.$transaction(async tx => {
        await requireSafeRole(tx);
        return work(tx);
      }, { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      throw accessFailure(error);
    }
  }

  // The readiness route needs no session, so callers share one check instead of each taking a connection.
  ready(): Promise<void> {
    if (!this.readiness || Date.now() > this.readiness.until) {
      // A check that never settles must not hold readiness after the database recovers.
      const entry = { until: Date.now() + 10_000, result: this.checkDatabase() };
      const settle = () => { entry.until = Date.now() + readinessWindow; };
      entry.result.then(settle, settle);
      this.readiness = entry;
    }
    return this.readiness.result;
  }

  async checkDatabase(): Promise<void> {
    if (!this.client) throw failure(503, 'database_unavailable');
    try { await this.client.$transaction(requireSafeRole); } catch (error) { throw accessFailure(error); }
  }

  async onModuleDestroy() { await this.client?.$disconnect(); }
}
