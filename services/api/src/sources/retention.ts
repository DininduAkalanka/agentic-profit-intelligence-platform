import { Inject, Injectable, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { describe, logEvent } from '../common/log.js';
import { TENANCY, type TenantAccess } from '../tenancy/access.js';
import type { SourceStore } from './store.js';
import { SOURCES } from './token.js';

// How long raw invoice files are kept (docs/06). Unset means files are never deleted automatically: the period is
// the founder's decision after legal and customer review, so the code never picks one.
export const RETENTION = Symbol('RETENTION');
export type RetentionSettings = { days: number } | null;
const BATCH = 100;
const HOUR = 3_600_000;

export function retentionFromEnv(env: NodeJS.ProcessEnv): RetentionSettings {
  const value = env.SOURCE_RETENTION_DAYS;
  if (value === undefined || value === '') return null;
  if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > 3650) throw new Error('SOURCE_RETENTION_DAYS must be 1 to 3650');
  return { days: Number(value) };
}

type Expiring = { tenant_id: string; document_id: string; storage_key: string };

// One pass over at most `batch` files past the period. Each file is deleted first and recorded after, so a crash in
// between only repeats the deletion next time; it never records a file as gone while it is still stored.
export async function expireSources(access: TenantAccess, store: SourceStore, days: number, batch = BATCH) {
  const files = await access.internal(tx => tx.$queryRaw<Expiring[]>`SELECT * FROM guard.expiring_sources(${days}::int, ${batch}::int)`);
  let removed = 0;
  for (const file of files) {
    await store.remove(file.tenant_id, file.storage_key);
    const [row] = await access.internal(tx => tx.$queryRaw<{ done: boolean }[]>`
      SELECT guard.record_source_removed(${file.tenant_id}::uuid, ${file.document_id}::uuid, ${file.storage_key}::uuid, ${days}::int) AS done`);
    if (row?.done) removed += 1;
  }
  return { removed };
}

// Runs a pass at start-up and then every hour, sooner while a full batch was found.
@Injectable()
export class RetentionService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(@Inject(TENANCY) private readonly access: TenantAccess, @Inject(SOURCES) private readonly sources: { store: SourceStore | null },
    @Inject(RETENTION) private readonly settings: { retention: RetentionSettings }) {}

  onApplicationBootstrap() {
    if (this.sources.store && this.settings.retention) this.schedule(0);
  }

  async beforeApplicationShutdown() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  private schedule(delayMs: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => { this.running = this.pass().finally(() => { this.running = null; }); }, delayMs);
    this.timer.unref();
  }

  private async pass() {
    let full = false;
    try {
      // Counts only: never a tenant, document or file name.
      const { removed } = await expireSources(this.access, this.sources.store!, this.settings.retention!.days);
      if (removed) logEvent('source_files_expired', { removed });
      full = removed >= BATCH;
    } catch (error) {
      logEvent('source_expiry_failed', describe(error));
    }
    this.schedule(full ? 0 : HOUR);
  }
}
