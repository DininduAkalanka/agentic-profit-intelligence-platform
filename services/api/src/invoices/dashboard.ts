import type { z } from 'zod';
import type { Dashboard, dashboardQuery } from '@profitguard/contracts/dashboard';
import { Prisma } from '../generated/prisma/client.js';
import { listAlerts } from './alerts.js';

type Recent = Omit<Dashboard['recent'][number], 'approvedAt'> & { approvedAt: Date };

export async function readDashboard(tx: Prisma.TransactionClient, tenantId: string, query: z.infer<typeof dashboardQuery>): Promise<Dashboard> {
  const { supplierId = null, from = null, to = null } = query;
  // The highest approved revision of an invoice is the one in effect. The date is checked after that, because an amendment can move it.
  const effective = Prisma.sql`(
    SELECT * FROM (
      SELECT DISTINCT ON (r.invoice_id) r.* FROM public.invoice_revisions r
      WHERE r.tenant_id = ${tenantId}::uuid AND (${supplierId}::uuid IS NULL OR r.supplier_id = ${supplierId}::uuid)
      ORDER BY r.invoice_id, r.revision DESC
    ) latest
    WHERE (${from}::date IS NULL OR latest.invoice_date >= ${from}::date) AND (${to}::date IS NULL OR latest.invoice_date <= ${to}::date)
  )`;
  const [now] = await tx.$queryRaw<{ asOf: Date; role: string }[]>`SELECT clock_timestamp() AS "asOf", guard.member_role()::text AS role`;
  const spend = await tx.$queryRaw<Dashboard['spend']>`
    SELECT e.currency, count(*)::int AS invoices, sum(e.total)::text AS total FROM ${effective} e GROUP BY e.currency ORDER BY e.currency`;
  const recent = await tx.$queryRaw<Recent[]>`
    SELECT e.invoice_id AS "invoiceId", e.revision, e.invoice_number AS "invoiceNumber", to_char(e.invoice_date, 'YYYY-MM-DD') AS date,
           s.name AS supplier, e.currency, e.total::text AS total, e.approved_at AS "approvedAt"
    FROM ${effective} e JOIN public.suppliers s ON (s.tenant_id, s.id) = (${tenantId}::uuid, e.supplier_id)
    ORDER BY e.approved_at DESC, e.invoice_id DESC LIMIT 10`;
  const pendingReview = now!.role === 'viewer' ? null : await tx.manualDocument.count({ where: { tenantId, state: 'needs_review' } });
  const alerts = await listAlerts(tx, tenantId, { ...query, status: 'open' });
  return { asOf: now!.asOf.toISOString(), spend, pendingReview, openAlerts: { count: alerts.items.length, more: alerts.nextCursor !== null },
    recent: recent.map(({ approvedAt, ...invoice }) => ({ ...invoice, approvedAt: approvedAt.toISOString() })) };
}
