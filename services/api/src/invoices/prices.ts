import type { z } from 'zod';
import type { priceQuery, PriceObservation } from '@profitguard/contracts/prices';
import { compareCosts, unitCost } from '@profitguard/financial-domain';
import { Prisma } from '../generated/prisma/client.js';
import { failure } from '../tenancy/access.js';
import { PriceCache } from './price-cache.js';

type Source = { lineId: string; invoiceId: string; revision: number; invoiceNumber: string; date: string; netCost: string; baseQuantity: string };
export type Row = Source & Pick<PriceObservation, 'currency' | 'baseUnit' | 'taxTreatment'>
  & { supplierId: string; supplier: string; productId: string; product: string; baseline: Source | null;
    status: 'open' | 'acknowledged' | 'dismissed'; version: number; decisionReason: string | null; decidedAt: Date | null };

function source({ lineId, invoiceId, revision, invoiceNumber, date, netCost, baseQuantity }: Source) {
  return { lineId, invoiceId, revision, invoiceNumber, date, netCost, baseQuantity, unitCost: unitCost({ netCost, baseQuantity }) };
}

export function observation(row: Row): PriceObservation {
  const { currency, baseUnit, taxTreatment, baseline } = row;
  const result = compareCosts(baseline, row, currency);
  return { ...source(row), supplier: { id: row.supplierId, name: row.supplier }, product: { id: row.productId, name: row.product },
    currency, baseUnit, taxTreatment, reason: result.reason,
    comparison: baseline && result.comparison ? { baseline: source(baseline), ...result.comparison } : null };
}

/** Prices are computed from the approved records, so a backdated approval or an amendment changes every later
 * comparison at once. A computed page is reused only while nothing it reads has changed (cachedPrices). */
export async function listPrices(tx: Prisma.TransactionClient, tenantId: string, query: Query) {
  await checkCursor(tx, tenantId, query.after);
  const rows = await cachedPrices(tx, tenantId, query);
  return { items: rows.slice(0, 100).map(observation), nextCursor: rows.length > 100 ? rows[99]!.lineId : null };
}

export async function checkCursor(tx: Prisma.TransactionClient, tenantId: string, after?: string) {
  if (after && !await tx.invoiceLine.findUnique({ where: { tenantId_id: { tenantId, id: after } }, select: { id: true } })) {
    throw failure(422, 'invalid_cursor');
  }
}

// Increase this when the rule below changes, so earlier decisions are asked again.
export const alertRule = 1;

/** The financial domain's inclusive +5% rule, as exact products. It must run here so that pages hold only alerts. */
const isIncrease = Prisma.sql`t.baseline_cost > 0
  AND (t.net_cost * t.baseline_quantity - t.baseline_cost * t.base_quantity) * 100 >= 5 * t.baseline_cost * t.base_quantity`;

type Query = z.infer<typeof priceQuery>;
type AlertFilter = { status: string | null; lineId: string | null };

const pages = new PriceCache<readonly Row[]>();

/** readPrices for the read-only pages, reused while the workspace's price marker is unchanged. The marker is read
 * first, in this transaction, so the rows computed after it include at least every change it stands for. Writers call
 * readPrices directly. A workspace without a marker yet is computed every time. */
export async function cachedPrices(tx: Prisma.TransactionClient, tenantId: string, query: Query, alerts?: AlertFilter): Promise<readonly Row[]> {
  const [marker] = await tx.$queryRaw<{ token: string }[]>`SELECT token::text FROM public.price_versions WHERE tenant_id = ${tenantId}::uuid`;
  if (!marker) return readPrices(tx, tenantId, query, alerts);
  const { after = null, supplierId = null, productId = null, currency = null, from = null, to = null } = query;
  const key = JSON.stringify([tenantId, marker.token, alertRule, after, supplierId, productId, currency, from, to, alerts?.status ?? null, alerts?.lineId ?? null, !!alerts]);
  const kept = pages.get(key);
  if (kept) return kept;
  const rows = Object.freeze((await readPrices(tx, tenantId, query, alerts)).map(row => Object.freeze({ ...row, baseline: row.baseline && Object.freeze({ ...row.baseline }) })));
  pages.set(key, rows);
  return rows;
}

/** Returns up to 101 rows, newest first. With a filter, only the price increases that match it. */
export async function readPrices(tx: Prisma.TransactionClient, tenantId: string, query: Query, alerts?: AlertFilter) {
  const { after = null, supplierId = null, productId = null, currency = null, from = null, to = null } = query;
  const alertFilter = alerts ? Prisma.sql`AND ${isIncrease} AND (${alerts.lineId}::uuid IS NULL OR t.id = ${alerts.lineId}::uuid)
    AND (${alerts.status}::text IS NULL OR coalesce(d.status, 'open') = ${alerts.status}::text)` : Prisma.empty;
  // Every stored revision was approved, so the highest one of an invoice is the one in effect. A viewer may read it without
  // access to drafts. The supplier, product and currency filters keep whole timelines. Dates are filtered after the baseline is found.
  return tx.$queryRaw<Row[]>`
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
      SELECT *, lag(id, back::int) OVER basis AS baseline_id, lag(net_cost, back::int) OVER basis AS baseline_cost,
             lag(base_quantity, back::int) OVER basis AS baseline_quantity
      FROM active
      WINDOW basis AS (PARTITION BY supplier_id, product_id, base_unit, currency, tax_treatment ORDER BY invoice_date, approved_at, id)
    ), page AS (
      SELECT t.*, coalesce(d.status, 'open') AS status, coalesce(d.version, 0) AS version, d.reason AS decision_reason, d.decided_at
      FROM timeline t
      LEFT JOIN public.alert_decisions d ON (d.tenant_id, d.line_id, d.baseline_line_id, d.rule_version)
          = (${tenantId}::uuid, t.id, t.baseline_id, ${alertRule}::int)
        AND NOT EXISTS (SELECT FROM public.alert_decisions n WHERE (n.tenant_id, n.line_id, n.baseline_line_id, n.rule_version)
          = (d.tenant_id, d.line_id, d.baseline_line_id, d.rule_version) AND n.version > d.version)
      WHERE (${from}::date IS NULL OR t.invoice_date >= ${from}::date) AND (${to}::date IS NULL OR t.invoice_date <= ${to}::date)
        ${alertFilter}
        AND (${after}::uuid IS NULL OR (t.invoice_date, t.id) < (
          SELECT r.invoice_date, l.id FROM public.invoice_lines l
          JOIN public.invoice_revisions r ON (r.tenant_id, r.id) = (l.tenant_id, l.revision_id)
          WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${after}::uuid))
      ORDER BY t.invoice_date DESC, t.id DESC LIMIT 101
    )
    SELECT a.id AS "lineId", a.invoice_id AS "invoiceId", a.revision, a.invoice_number AS "invoiceNumber",
           to_char(a.invoice_date, 'YYYY-MM-DD') AS date, a.net_cost::text AS "netCost", trim_scale(a.base_quantity)::text AS "baseQuantity",
           a.currency, a.base_unit AS "baseUnit", a.tax_treatment AS "taxTreatment",
           s.id AS "supplierId", s.name AS supplier, p.id AS "productId", p.name AS product,
           CASE WHEN b.id IS NOT NULL THEN jsonb_build_object('lineId', b.id, 'invoiceId', br.invoice_id, 'revision', br.revision,
             'invoiceNumber', br.invoice_number, 'date', to_char(br.invoice_date, 'YYYY-MM-DD'),
             'netCost', b.net_cost::text, 'baseQuantity', trim_scale(b.base_quantity)::text) END AS baseline,
           a.status, a.version, a.decision_reason AS "decisionReason", a.decided_at AS "decidedAt"
    FROM page a
    LEFT JOIN public.invoice_lines b ON (b.tenant_id, b.id) = (${tenantId}::uuid, a.baseline_id)
    LEFT JOIN public.invoice_revisions br ON (br.tenant_id, br.id) = (${tenantId}::uuid, b.revision_id)
    JOIN public.suppliers s ON (s.tenant_id, s.id) = (${tenantId}::uuid, a.supplier_id)
    JOIN public.products p ON (p.tenant_id, p.id) = (${tenantId}::uuid, a.product_id)
    ORDER BY a.invoice_date DESC, a.id DESC`;
}
