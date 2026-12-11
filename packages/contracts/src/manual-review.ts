import { z } from 'zod';
import { decimalText } from './schemas.ts';
import { id, pagination, printable } from './tenancy.ts';

export const baseUnit = z.enum(['g', 'kg', 'mL', 'L', 'each']);
const money = decimalText.regex(/^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,2})?$/).nullable();
const canonicalId = id.toLowerCase();
const name = z.string().trim().min(1).max(120).regex(printable);
const invoiceNumber = z.string().trim().min(1).max(80).regex(printable);
const reason = z.string().trim().min(1).max(500).regex(printable);
const revision = z.number().int().min(1).max(2147483647);
const state = z.enum(['needs_review', 'approved', 'rejected']);

export const draftInput = z.strictObject({
  supplierId: canonicalId.nullable(), invoiceNumber: invoiceNumber.nullable(),
  date: z.iso.date().refine(date => date >= '0001-01-01', 'Invalid invoice date').nullable(),
  currency: z.enum(['USD', 'LKR']).nullable(), freightBasis: z.literal('excluded').nullable(),
  headerDiscount: money, fees: money, total: money,
  lines: z.array(z.strictObject({
    productId: canonicalId.nullable(), mappingId: canonicalId.nullable().optional(),
    quantity: decimalText.nullable(), unit: baseUnit.or(z.literal('pack')).nullable(),
    subtotal: money, lineDiscount: money, discountEligible: z.boolean().nullable(),
    tax: money, taxTreatment: z.enum(['recoverable', 'nonrecoverable']).nullable(),
  })).max(100),
});
export const manualListRow = z.strictObject({
  documentId: id, revision, state, approvedRevision: revision.nullable(), invoiceNumber: invoiceNumber.nullable(),
});
export const manualRecord = manualListRow.extend({
  draft: draftInput.nullable(),
  // The invoice in effect while a later revision is open or rejected. Receipts saved before this field existed lack it.
  approvedDraft: draftInput.nullable().default(null),
  validation: z.strictObject({ reason: z.string().nullable(), difference: z.string().nullable() }),
});
export const manualPage = z.strictObject({ items: z.array(manualListRow).max(100), nextCursor: id.nullable() });
export const draftSave = z.strictObject({ expectedRevision: revision, draft: draftInput });
export const decision = z.strictObject({ expectedRevision: revision, reason });
export const amendment = z.strictObject({ expectedApprovedRevision: revision, reason });
export const supplierCreate = z.strictObject({ name });
export const productCreate = z.strictObject({ name, baseUnit });
export const productResult = productCreate.extend({ id });
export const productPage = z.strictObject({ items: z.array(productResult).max(100), nextCursor: id.nullable() });
export const packCreate = z.strictObject({ supplierId: canonicalId, productId: canonicalId, label: name,
  baseUnitsPerPack: decimalText.regex(/[1-9]/), evidence: reason });
export const packResult = packCreate.omit({ evidence: true }).extend({ id, version: revision });
export const packPage = z.strictObject({ items: z.array(packResult).max(100), nextCursor: id.nullable() });
export const packPagination = pagination.extend({ supplierId: canonicalId.optional() });
export const reviewPagination = pagination;
export const exportPagination = pagination.extend({ limit: z.string().regex(/^(?:100|[1-9][0-9]?)$/).optional() });
export const reviewSchemas = { DraftSave: draftSave, InvoiceDecision: decision, InvoiceAmendment: amendment,
  ManualRecord: manualRecord, ManualPage: manualPage, SupplierCreate: supplierCreate,
  SupplierResult: supplierCreate.extend({ id }),
  ProductCreate: productCreate, ProductResult: productResult, ProductPage: productPage,
  PackSizeCreate: packCreate, PackSize: packResult, PackSizePage: packPage };
export type Draft = z.infer<typeof draftInput>;
export type ManualRecord = z.infer<typeof manualRecord>;
