import type { Draft, ManualRecord } from '@profitguard/contracts/manual-review';
import type { Prisma } from '../generated/prisma/client.js';

type Duplicate = ManualRecord['duplicates'][number];

// Increase this when the matching rule changes, so earlier decisions are asked again.
export const duplicateRule = 1;

export const normalizedNumber = (number: string) => number.normalize('NFC').toUpperCase();

/** Invoices in effect with the same supplier, currency, total and invoice number as this draft. */
export async function findDuplicates(tx: Prisma.TransactionClient, tenantId: string, documentId: string, revision: number,
  draft: Draft | null): Promise<Duplicate[]> {
  if (!draft?.supplierId || !draft.invoiceNumber || !draft.currency || !draft.total) return [];
  const number = normalizedNumber(draft.invoiceNumber);
  const rows = await tx.$queryRaw<Duplicate[]>`
    SELECT d.id AS "documentId", r.revision, r.invoice_number AS "invoiceNumber", to_char(r.invoice_date, 'YYYY-MM-DD') AS date,
           r.currency, r.total::text AS total, v.reason AS "distinctReason",
           (SELECT count(*)::int FROM public.invoice_lines l WHERE l.tenant_id = r.tenant_id AND l.revision_id = r.id) AS lines
    FROM public.invoice_revisions r
    JOIN public.manual_documents d ON (d.tenant_id, d.id, d.approved_revision) = (r.tenant_id, r.invoice_id, r.revision)
    LEFT JOIN public.duplicate_decisions v ON (v.tenant_id, v.document_id, v.revision, v.other_id, v.other_revision, v.rule_version)
      = (r.tenant_id, ${documentId}::uuid, ${revision}::int, r.invoice_id, r.revision, ${duplicateRule}::int)
    WHERE r.tenant_id = ${tenantId}::uuid AND r.supplier_id = ${draft.supplierId}::uuid AND r.currency = ${draft.currency}
      AND r.total = ${draft.total}::numeric AND r.invoice_id <> ${documentId}::uuid
    ORDER BY r.approved_at, r.id`;
  return rows.filter(row => normalizedNumber(row.invoiceNumber) === number);
}
