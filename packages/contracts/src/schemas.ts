import { z } from 'zod';

// Fourteen integer places and six fractional places fit NUMERIC(20,6).
export const decimalText = z.string().max(21).regex(/^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/);
export const currencyScale = { USD: 2, LKR: 2 } as const;
const uuid = z.uuid().regex(/^[0-9a-f-]+$/);
const currency = z.enum(['USD', 'LKR']);
const baseUnit = z.enum(['g', 'kg', 'mL', 'L', 'each']);
const amount = decimalText.nullable();

const line = z.strictObject({
  id: uuid, productId: uuid.nullable(), subtotal: amount, lineDiscount: amount,
  discountEligible: z.boolean().nullable(), tax: amount,
  taxTreatment: z.enum(['recoverable', 'nonrecoverable']).nullable(),
  quantity: amount, unit: z.enum(['g', 'kg', 'mL', 'L', 'each', 'pack']).nullable(),
  baseUnit: baseUnit.nullable(),
  // Supplied by the trusted caller from a reviewed mapping for this line.
  pack: z.strictObject({ mappingId: uuid, factor: decimalText, unit: baseUnit }).nullable(),
});

export const invoiceSchema = z.strictObject({
  tenantId: uuid, supplierId: uuid.nullable(), revisionId: uuid,
  status: z.enum(['draft', 'approved', 'superseded', 'rejected']),
  kind: z.enum(['purchase', 'credit', 'return']), date: z.iso.date().nullable(), currency: currency.nullable(),
  freightBasis: z.enum(['excluded', 'included']).nullable(),
  headerDiscount: amount, fees: amount, total: amount, lines: z.array(line).min(1).max(1000),
});
export type Invoice = z.infer<typeof invoiceSchema>;
export type Line = Invoice['lines'][number];
export type BaseUnit = z.infer<typeof baseUnit>;

export const reviewReasonSchema = z.enum([
  'baseline_not_earlier', 'different_basis', 'different_currency', 'different_party',
  'discount_exceeds_subtotal', 'duplicate_line_id', 'incompatible_unit', 'invalid_currency_precision',
  'invalid_invoice', 'invalid_quantity', 'invalid_threshold', 'missing_baseline', 'not_approved_purchase',
  'numeric_overflow', 'total_mismatch', 'unexpected_pack_mapping', 'unknown_amount', 'unknown_basis',
  'unknown_currency', 'unknown_discount_basis', 'unknown_pack', 'unknown_product', 'unknown_quantity',
  'unknown_tax', 'unsupported_freight_basis', 'zero_baseline',
]);
export type ReviewReason = z.infer<typeof reviewReasonSchema>;
const minorAmount = z.string().regex(/^-?(?:0|[1-9][0-9]{0,13})\.[0-9]{2}$/);
const costBasis = z.strictObject({ netCost: decimalText, baseQuantity: decimalText });
const displayedUnitCost = z.string().regex(/^(?:0|[1-9][0-9]{0,13})\.[0-9]{6}$/);
const comparison = z.strictObject({
  baselineRevisionId: uuid, currentRevisionId: uuid, baselineLineId: uuid, currentLineId: uuid,
  currency, baseUnit, baselineCostBasis: costBasis, currentCostBasis: costBasis,
  baselineUnitCost: displayedUnitCost, currentUnitCost: displayedUnitCost,
  changePct: z.string().regex(/^-?(?:0|[1-9][0-9]{0,39})\.[0-9]{2}$/),
  estimatedImpact: minorAmount, increaseAlert: z.boolean(),
  baselineReconciliationDifference: minorAmount, currentReconciliationDifference: minorAmount,
});
export const comparisonResultSchema = z.union([
  z.strictObject({ reason: z.null(), comparison }),
  z.strictObject({ reason: reviewReasonSchema, comparison: z.null() }),
]);
export type ComparisonResult = z.infer<typeof comparisonResultSchema>;

export const healthSchema = z.strictObject({ status: z.literal('ok') });
export const readinessSchema = z.strictObject({ status: z.literal('ready') });
export const mockSchema = z.strictObject({
  source: z.literal('synthetic'), invoice_number: z.string().min(1).max(80), due_date: z.null(),
});
export const manualRequestSchema = z.strictObject({ mode: z.literal('manual') });
export const manualDraftSchema = z.strictObject({
  documentId: uuid, revision: z.literal(1), state: z.literal('needs_review'),
});
