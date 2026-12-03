import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { HttpException, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import type { JSONWebKeySet } from 'jose';
import { PrismaClient, type Prisma } from '../generated/prisma/client.js';
import { sessionVerifier, type Identity } from './session.js';

export type TenantSettings = { databaseUrl: string; issuer: string; audience: string; jwks: JSONWebKeySet; poolSize?: number };
export const TENANCY = Symbol('TENANCY');
export class AccessFailure extends HttpException {}
export function failure(status: number, code: string): AccessFailure {
  return new AccessFailure({ type: 'about:blank', title: code.replaceAll('_', ' '), status, code, traceId: randomUUID(), retryable: status === 503 }, status);
}
export function settingsFromEnv(env: NodeJS.ProcessEnv): TenantSettings | undefined {
  const { AUTH_ISSUER: issuer, AUTH_AUDIENCE: audience } = env;
  const databaseUrl = env.DATABASE_URL_FILE ? readFileSync(env.DATABASE_URL_FILE, 'utf8').trim() : env.DATABASE_URL;
  const keys = env.AUTH_PUBLIC_JWKS_FILE ? readFileSync(env.AUTH_PUBLIC_JWKS_FILE, 'utf8') : env.AUTH_PUBLIC_JWKS;
  if (![databaseUrl, issuer, audience, keys].some(Boolean)) return undefined;
  if (!databaseUrl || !issuer || !audience || !keys) throw new Error('Incomplete tenant configuration');
  return { databaseUrl, issuer, audience, jwks: JSON.parse(keys) };
}

export class TenantAccess implements OnModuleDestroy {
  private readonly client?: PrismaClient;
  private readonly verify?: ReturnType<typeof sessionVerifier>;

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
    work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if (!this.client) throw failure(503, 'database_unavailable');
    try {
      return await this.client.$transaction(async tx => {
        const [role] = await tx.$queryRaw<{ safe: boolean }[]>`
          SELECT (session_user = current_user AND rolname = 'profitguard_app' AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
              AND NOT has_schema_privilege(current_user,'public','CREATE')
              AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
              AND NOT EXISTS (SELECT FROM pg_class WHERE relowner = r.oid AND relkind IN ('r','p'))
            ) AS safe FROM pg_roles r WHERE rolname = current_user`;
        if (!role?.safe) throw failure(503, 'unsafe_database_role');
        await tx.$queryRaw`SELECT set_config('profitguard.issuer',${identity.issuer},true),
          set_config('profitguard.subject',${identity.subject},true), set_config('profitguard.tenant',${tenant ?? ''},true),
          set_config('profitguard.email',${identity.verifiedEmail},true)`;
        if (tenant) {
          const member = await tx.membership.findFirst({ where: { tenantId: tenant, issuer: identity.issuer, subject: identity.subject, active: true }, select: { id: true } });
          if (!member) throw failure(404, 'workspace_unavailable');
        }
        return work(tx);
      }, { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw failure(503, 'database_unavailable');
    }
  }
  async onModuleDestroy() { await this.client?.$disconnect(); }
}
