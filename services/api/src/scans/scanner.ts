import type { TenantAccess } from '../tenancy/access.js';
import type { SourceStore } from '../sources/store.js';
import { describe, logEvent } from '../common/log.js';
import type { Clamd, Verdict } from './clamd.js';

// Long enough for a 10 MiB stream on a slow machine; a lease that runs out counts as a failed attempt.
export const scanLeaseSeconds = 120;
export type ScanSettings = { clamd: Clamd; maxSignatureAgeHours: number };
export type ScanOutcome = 'idle' | 'unavailable' | 'stale_signatures' | 'clean' | 'infected' | 'retry' | 'failed' | 'stale';

type Claimed = { tenant_id: string; document_id: string; storage_key: string; scan_version: bigint };

// Scan at most one file. Nothing is claimed unless the daemon answers and its signatures are recent, so a
// scanner outage or an offline updater leaves files waiting rather than spending their attempts.
export async function scanOnce(access: TenantAccess, store: SourceStore, settings: ScanSettings, now = new Date()): Promise<ScanOutcome> {
  let engine: string;
  try {
    const signatures = await settings.clamd.signatures();
    if (now.getTime() - signatures.publishedAt.getTime() > settings.maxSignatureAgeHours * 3_600_000) return 'stale_signatures';
    engine = signatures.engine;
  } catch {
    return 'unavailable';
  }
  const [file] = await access.internal(tx => tx.$queryRaw<Claimed[]>`SELECT * FROM guard.claim_scan(${scanLeaseSeconds}::int)`);
  if (!file) return 'idle';
  let verdict: Verdict;
  try {
    verdict = await settings.clamd.scan(await store.read(file.tenant_id, file.storage_key), engine);
  } catch {
    verdict = { verdict: 'error', reason: 'source_unavailable' };
  }
  const signature = verdict.verdict === 'infected' ? verdict.signature : null;
  const recorded = verdict.verdict === 'error' ? null : verdict.engine;
  const [row] = await access.internal(tx => tx.$queryRaw<{ result: ScanOutcome }[]>`
    SELECT guard.record_scan(${file.tenant_id}::uuid, ${file.document_id}::uuid, ${file.scan_version}::bigint,
      ${verdict.verdict}::text, ${recorded}::text, ${signature}::text) AS result`);
  // Only the outcome and a fixed reason are logged: never the tenant, the file or the signature name.
  if (verdict.verdict === 'error') logEvent('source_scan_error', { reason: verdict.reason, result: row?.result });
  return row?.result ?? 'stale';
}

// One scan at a time per API process; several processes share the queue through the database leases.
export class ScanLoop {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private idleMs = 2_000;

  constructor(private readonly access: TenantAccess, private readonly store: SourceStore, private readonly settings: ScanSettings) {}

  start() {
    this.schedule(0);
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  private schedule(delayMs: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().finally(() => { this.running = null; });
    }, delayMs);
    this.timer.unref();
  }

  private async tick() {
    let outcome: ScanOutcome;
    try {
      outcome = await scanOnce(this.access, this.store, this.settings);
    } catch (error) {
      logEvent('source_scan_failed', describe(error));
      outcome = 'unavailable';
    }
    if (outcome === 'unavailable' || outcome === 'stale_signatures') {
      if (this.idleMs === 2_000) logEvent('source_scan_waiting', { reason: outcome });
      this.idleMs = Math.min(this.idleMs * 2, 60_000);
      this.schedule(this.idleMs);
    } else if (outcome === 'idle') {
      this.idleMs = 2_000;
      this.schedule(this.idleMs);
    } else {
      this.idleMs = 2_000;
      this.schedule(0);
    }
  }
}

export function scanSettingsFromEnv(env: NodeJS.ProcessEnv, clamd: Clamd | null): ScanSettings | null {
  if (!clamd) return null;
  const hours = Number(env.SCAN_MAX_SIGNATURE_AGE_HOURS ?? '72');
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error('SCAN_MAX_SIGNATURE_AGE_HOURS must be 1 to 168');
  return { clamd, maxSignatureAgeHours: hours };
}
