import type { z } from 'zod';
import type { alertDecision, alertQuery, PriceAlert } from '@profitguard/contracts/prices';
import type { Prisma } from '../generated/prisma/client.js';
import { failure } from '../tenancy/access.js';
import { alertRule, cachedPrices, checkCursor, observation, readPrices, type Row } from './prices.js';
import { requireReviewer } from './review.js';

type Tx = Prisma.TransactionClient;

function alert(row: Row): PriceAlert[] {
  const { reason, comparison, ...item } = observation(row);
  // The query and the comparison apply the same rule. A price too large to compare has a reason instead of an alert.
  if (reason !== null || !comparison?.increaseAlert) return [];
  return [{ ...item, comparison, type: 'price_increase', status: row.status, version: row.version,
    decision: row.decidedAt ? { reason: row.decisionReason!, decidedAt: row.decidedAt.toISOString() } : null }];
}

export async function listAlerts(tx: Tx, tenantId: string, query: z.infer<typeof alertQuery>) {
  await checkCursor(tx, tenantId, query.after);
  const rows = await cachedPrices(tx, tenantId, query, { status: query.status ?? null, lineId: null });
  return { items: rows.slice(0, 100).flatMap(alert), nextCursor: rows.length > 100 ? rows[99]!.lineId : null };
}

export async function decideAlert(tx: Tx, tenantId: string, lineId: string, input: z.infer<typeof alertDecision>) {
  await requireReviewer(tx, true);
  const find = async () => (await readPrices(tx, tenantId, {}, { status: null, lineId })).flatMap(alert)[0];
  const current = await find();
  if (!current) {
    // The line exists in an earlier revision, or its price no longer stands out.
    const known = await tx.invoiceLine.findUnique({ where: { tenantId_id: { tenantId, id: lineId } }, select: { id: true } });
    throw known ? failure(409, 'alert_changed') : failure(404, 'alert_unavailable');
  }
  if (current.comparison.baseline.lineId !== input.baselineLineId) throw failure(409, 'alert_changed');
  const [result] = await tx.$queryRaw<{ outcome: number }[]>`SELECT guard.decide_alert(${lineId}::uuid, ${input.baselineLineId}::uuid,
    ${alertRule}::int, ${input.expectedVersion}::int, ${input.status}::text, ${input.reason}::text) AS outcome`;
  if (result?.outcome === 403) throw failure(403, 'reviewer_required');
  if (result?.outcome !== 200) throw failure(409, 'alert_changed');
  return (await find())!;
}
