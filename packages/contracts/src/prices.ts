import { z } from 'zod';
import { decimalText, reviewReasonSchema } from './schemas.ts';
import { id, pagination } from './tenancy.ts';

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
export const priceSchemas = {
  PriceObservationPage: z.strictObject({ items: z.array(priceObservation).max(100), nextCursor: id.nullable() }),
};
export type PriceObservation = z.infer<typeof priceObservation>;
