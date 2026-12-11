import { z } from 'zod';
import { priceQuery } from './prices.ts';
import { id } from './tenancy.ts';

const currency = z.enum(['USD', 'LKR']);
const total = z.string().regex(/^(?:0|[1-9][0-9]*)\.[0-9]{2}$/);

export const dashboard = z.strictObject({
  asOf: z.iso.datetime(),
  // Stated totals of the approved invoices in effect. Currencies are never added together.
  spend: z.array(z.strictObject({ currency, invoices: z.number().int().min(1), total })),
  // Drafts are visible to reviewers only, so a viewer gets null.
  pendingReview: z.number().int().min(0).nullable(),
  openAlerts: z.strictObject({ count: z.number().int().min(0).max(100), more: z.boolean() }),
  recent: z.array(z.strictObject({
    invoiceId: id, revision: z.number().int().min(1), invoiceNumber: z.string(), date: z.iso.date(), supplier: z.string(),
    currency, total, approvedAt: z.iso.datetime(),
  })).max(10),
});
export const dashboardQuery = priceQuery.pick({ supplierId: true, from: true, to: true });
export const dashboardSchemas = { Dashboard: dashboard };
export type Dashboard = z.infer<typeof dashboard>;
