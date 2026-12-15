import { z } from 'zod';
import { decimalText } from './schemas.ts';
import { id, pagination, printable } from './tenancy.ts';
import { sourceSummary } from './sources.ts';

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
// The line of the uploaded file behind a value the worker proposed: a header field, or a whole invoice line.
export const headerFields = ['invoiceNumber', 'date', 'currency', 'freightBasis', 'headerDiscount', 'fees', 'total'] as const;
export const evidence = z.strictObject({
  field: z.string().regex(/^(?:invoiceNumber|date|currency|freightBasis|headerDiscount|fees|total|lines\.(?:0|[1-9][0-9]?))$/),
  lineId: z.string().regex(/^p(?:[1-9]|10)-l[1-9][0-9]{0,3}$/),
  text: z.string().min(1).max(1000).regex(printable).refine(text => text.trim() === text, 'Untrimmed text'),
});
export type Evidence = z.infer<typeof evidence>;
export const manualListRow = z.strictObject({
  documentId: id, revision, state, approvedRevision: revision.nullable(), invoiceNumber: invoiceNumber.nullable(),
  // The uploaded file behind a draft. Typed and CSV drafts, and receipts saved before uploads, have none.
  source: sourceSummary.nullable().default(null),
});
export const manualRecord = manualListRow.extend({
  draft: draftInput.nullable(),
  // The invoice in effect while a later revision is open or rejected. Receipts saved before this field existed lack it.
  approvedDraft: draftInput.nullable().default(null),
  validation: z.strictObject({ reason: z.string().nullable(), difference: z.string().nullable() }),
  // Where the worker read the values that still stand. A value that a person changed is no longer listed.
  evidence: z.array(evidence).default([]),
  // Approved invoices that an open draft may repeat. Each one blocks approval until it has a reason why it is different.
  duplicates: z.array(z.strictObject({
    documentId: id, revision, invoiceNumber, date: z.iso.date(), currency: z.enum(['USD', 'LKR']), total: decimalText,
    lines: z.number().int().min(1), distinctReason: reason.nullable(),
  })).default([]),
});
export const manualPage = z.strictObject({ items: z.array(manualListRow).max(100), nextCursor: id.nullable() });
export const draftSave = z.strictObject({ expectedRevision: revision, draft: draftInput });
export const decision = z.strictObject({ expectedRevision: revision, reason });
export const amendment = z.strictObject({ expectedApprovedRevision: revision, reason });
export const distinctInput = z.strictObject({ expectedRevision: revision, duplicateId: canonicalId, duplicateRevision: revision, reason });
export const supplierCreate = z.strictObject({ name });
export const productCreate = z.strictObject({ name, baseUnit });
export const productResult = productCreate.extend({ id });
export const productPage = z.strictObject({ items: z.array(productResult).max(100), nextCursor: id.nullable() });
// Version 1 of the import template. The header must name exactly these columns.
export const importColumns = ['invoice_ref', 'supplier', 'invoice_number', 'invoice_date', 'currency', 'freight_basis', 'invoice_discount', 'fees',
  'total', 'product', 'quantity', 'unit', 'pack_name', 'subtotal', 'line_discount', 'discount_eligible', 'tax', 'tax_treatment'] as const;
export const importError = z.strictObject({
  row: z.number().int().min(1), column: z.enum(importColumns).nullable(),
  code: z.enum(['invalid_encoding', 'invalid_header', 'invalid_structure', 'empty_file', 'too_many_rows', 'too_many_lines', 'required',
    'invalid_text', 'invalid_amount', 'invalid_quantity', 'invalid_date', 'invalid_choice', 'conflicting_value',
    'unknown_supplier', 'unknown_product', 'unknown_pack']),
});
export type ImportError = z.infer<typeof importError>;
export const documentImport = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  documents: z.array(z.strictObject({ documentId: id, reference: z.string(), lines: z.number().int().min(1).max(100) })).min(1).max(2000),
});
export const importQuery = z.strictObject({ repeat: z.literal('true').optional() });
export const packCreate = z.strictObject({ supplierId: canonicalId, productId: canonicalId, label: name,
  baseUnitsPerPack: decimalText.regex(/[1-9]/), evidence: reason });
export const packResult = packCreate.omit({ evidence: true }).extend({ id, version: revision });
export const packPage = z.strictObject({ items: z.array(packResult).max(100), nextCursor: id.nullable() });
export const packPagination = pagination.extend({ supplierId: canonicalId.optional() });
export const reviewPagination = pagination;
export const exportPagination = pagination.extend({ limit: z.string().regex(/^(?:100|[1-9][0-9]?)$/).optional() });
export const reviewSchemas = { DraftSave: draftSave, InvoiceDecision: decision, InvoiceAmendment: amendment,
  DistinctInvoice: distinctInput, ManualRecord: manualRecord, ManualPage: manualPage, SupplierCreate: supplierCreate,
  SupplierResult: supplierCreate.extend({ id }),
  ProductCreate: productCreate, ProductResult: productResult, ProductPage: productPage,
  PackSizeCreate: packCreate, PackSize: packResult, PackSizePage: packPage,
  InvoiceImport: documentImport };
export type Draft = z.infer<typeof draftInput>;
export type ManualRecord = z.infer<typeof manualRecord>;
