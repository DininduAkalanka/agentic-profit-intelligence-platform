import type { z } from 'zod';
import type { priceQuery, PriceObservation } from '@profitguard/contracts/prices';
import { compareCosts, unitCost } from '@profitguard/financial-domain';
import type { Prisma } from '../generated/prisma/client.js';
import { failure } from '../tenancy/access.js';

type Source = { lineId: string; invoiceId: string; revision: number; invoiceNumber: string; date: string; netCost: string; baseQuantity: string };
type Row = Source & Pick<PriceObservation, 'currency' | 'baseUnit' | 'taxTreatment'>
  & { supplierId: string; supplier: string; productId: string; product: string; baseline: Source | null };

function source({ lineId, invoiceId, revision, invoiceNumber, date, netCost, baseQuantity }: Source) {
  return { lineId, invoiceId, revision, invoiceNumber, date, netCost, baseQuantity, unitCost: unitCost({ netCost, baseQuantity }) };
}

function observation(row: Row): PriceObservation {
  const { currency, baseUnit, taxTreatment, baseline } = row;
  const result = compareCosts(baseline, row, currency);
  return { ...source(row), supplier: { id: row.supplierId, name: row.supplier }, product: { id: row.productId, name: row.product },
    currency, baseUnit, taxTreatment, reason: result.reason,
    comparison: baseline && result.comparison ? { baseline: source(baseline), ...result.comparison } : null };
}

/** Prices come from the approved records on every read, so a backdated approval or an amendment
 * changes every later comparison at once. Nothing is stored that could go stale. */
export async function listPrices(tx: Prisma.TransactionClient, tenantId: string, query: z.infer<typeof priceQuery>) {
  const { after = null, supplierId = null, productId = null, currency = null, from = null, to = null } = query;
  if (after && !await tx.invoiceLine.findUnique({ where: { tenantId_id: { tenantId, id: after } }, select: { id: true } })) {
    throw failure(422, 'invalid_cursor');
  }
  // Every stored revision was approved, so the highest one of an invoice is the one in effect. A viewer may read it without
  // access to drafts. The supplier, product and currency filters keep whole timelines. Dates are filtered after the baseline is found.
  const rows = await tx.$queryRaw<Row[]>`
    WITH effective AS (
      SELECT DISTINCT ON (r.invoice_id) r.* FROM public.invoice_revisions r
      WHERE r.tenant_id = ${tenantId}::uuid ORDER BY r.invoice_id, r.revision DESC
    ), active AS (
      SELECT l.id, l.product_id, l.base_unit, l.tax_treatment, l.net_cost, l.base_quantity,
             r.invoice_id, r.revision, r.invoice_number, r.invoice_date, r.supplier_id, r.currency, r.approved_at,
             row_number() OVER (basis ORDER BY r.invoice_date, r.approved_at, l.id) - rank() OVER (basis ORDER BY r.invoice_date) + 1 AS back
      FROM effective r JOIN public.invoice_lines l ON (l.tenant_id, l.revision_id) = (r.tenant_id, r.id)
      WHERE (${supplierId}::uuid IS NULL OR r.supplier_id = ${supplierId}::uuid)
        AND (${productId}::uuid IS NULL OR l.product_id = ${productId}::uuid)
        AND (${currency}::text IS NULL OR r.currency = ${currency}::text)
      WINDOW basis AS (PARTITION BY r.supplier_id, l.product_id, l.base_unit, r.currency, l.tax_treatment)
    ), timeline AS (
      -- Stepping back over the rows of the same date reaches the last approval of the date before it.
      SELECT *, lag(id, back::int) OVER (PARTITION BY supplier_id, product_id, base_unit, currency, tax_treatment
        ORDER BY invoice_date, approved_at, id) AS baseline_id
      FROM active
    ), page AS (
      SELECT * FROM timeline
      WHERE (${from}::date IS NULL OR invoice_date >= ${from}::date) AND (${to}::date IS NULL OR invoice_date <= ${to}::date)
        AND (${after}::uuid IS NULL OR (invoice_date, id) < (
          SELECT r.invoice_date, l.id FROM public.invoice_lines l
          JOIN public.invoice_revisions r ON (r.tenant_id, r.id) = (l.tenant_id, l.revision_id)
          WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${after}::uuid))
      ORDER BY invoice_date DESC, id DESC LIMIT 101
    )
    SELECT a.id AS "lineId", a.invoice_id AS "invoiceId", a.revision, a.invoice_number AS "invoiceNumber",
           to_char(a.invoice_date, 'YYYY-MM-DD') AS date, a.net_cost::text AS "netCost", trim_scale(a.base_quantity)::text AS "baseQuantity",
           a.currency, a.base_unit AS "baseUnit", a.tax_treatment AS "taxTreatment",
           s.id AS "supplierId", s.name AS supplier, p.id AS "productId", p.name AS product,
           CASE WHEN b.id IS NOT NULL THEN jsonb_build_object('lineId', b.id, 'invoiceId', br.invoice_id, 'revision', br.revision,
             'invoiceNumber', br.invoice_number, 'date', to_char(br.invoice_date, 'YYYY-MM-DD'),
             'netCost', b.net_cost::text, 'baseQuantity', trim_scale(b.base_quantity)::text) END AS baseline
    FROM page a
    LEFT JOIN public.invoice_lines b ON (b.tenant_id, b.id) = (${tenantId}::uuid, a.baseline_id)
    LEFT JOIN public.invoice_revisions br ON (br.tenant_id, br.id) = (${tenantId}::uuid, b.revision_id)
    JOIN public.suppliers s ON (s.tenant_id, s.id) = (${tenantId}::uuid, a.supplier_id)
    JOIN public.products p ON (p.tenant_id, p.id) = (${tenantId}::uuid, a.product_id)
    ORDER BY a.invoice_date DESC, a.id DESC`;
  return { items: rows.slice(0, 100).map(observation), nextCursor: rows.length > 100 ? rows[99]!.lineId : null };
}
