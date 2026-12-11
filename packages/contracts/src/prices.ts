import { z } from 'zod';
import { decimalText, reviewReasonSchema } from './schemas.ts';
import { id, pagination, printable } from './tenancy.ts';

const canonicalId = id.toLowerCase();
const currency = z.enum(['USD', 'LKR']);
const date = z.iso.date().refine(value => value >= '0001-01-01', 'Invalid date');
const unitCost = z.string().regex(/^(?:0|[1-9][0-9]{0,13})\.[0-9]{6}$/).nullable();

// One line of an invoice in effect, with the amounts behind its price.
const source = z.strictObject({
  lineId: id, invoiceId: id, revision: z.number().int().min(1), invoiceNumber: z.string(), date: z.iso.date(),
  netCost: decimalText, baseQuantity: decimalText, unitCost,
});
export const priceObservation = source.extend({
  supplier: z.strictObject({ id, name: z.string() }), product: z.strictObject({ id, name: z.string() }),
  currency, baseUnit: z.enum(['g', 'kg', 'mL', 'L', 'each']), taxTreatment: z.enum(['recoverable', 'nonrecoverable']),
  // Why there is no comparison, or null when there is one.
  reason: reviewReasonSchema.nullable(),
  comparison: z.strictObject({
    baseline: source, changePct: z.string().regex(/^-?[0-9]+\.[0-9]{2}$/),
    estimatedImpact: z.string().regex(/^-?[0-9]+\.[0-9]{2}$/), increaseAlert: z.boolean(),
  }).nullable(),
});
export const priceQuery = pagination.extend({ supplierId: canonicalId.optional(), productId: canonicalId.optional(),
  currency: currency.optional(), from: date.optional(), to: date.optional() });
const alertStatus = z.enum(['open', 'acknowledged', 'dismissed']);
export const priceAlert = priceObservation.omit({ reason: true }).extend({
  comparison: priceObservation.shape.comparison.unwrap(), type: z.literal('price_increase'), status: alertStatus,
  // The number of decisions so far. Send it back with the next one.
  version: z.number().int().min(0),
  decision: z.strictObject({ reason: z.string(), decidedAt: z.iso.datetime() }).nullable(),
});
export const alertQuery = priceQuery.extend({ status: alertStatus.optional(), type: z.literal('price_increase').optional() });
export const alertDecision = z.strictObject({
  baselineLineId: canonicalId, expectedVersion: z.number().int().min(0).max(2147483646), status: alertStatus.exclude(['open']),
  reason: z.string().trim().min(1).max(500).regex(printable),
});
export const priceSchemas = {
  PriceAlert: priceAlert, AlertDecision: alertDecision,
  PriceAlertPage: z.strictObject({ items: z.array(priceAlert).max(100), nextCursor: id.nullable() }),
  PriceObservationPage: z.strictObject({ items: z.array(priceObservation).max(100), nextCursor: id.nullable() }),
};
export type PriceAlert = z.infer<typeof priceAlert>;
export type PriceObservation = z.infer<typeof priceObservation>;
