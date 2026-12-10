import type { Prisma } from '../generated/prisma/client.js';
import { failure } from '../tenancy/access.js';

const header = 'document_id,approved_revision,invoice_number,invoice_date,supplier,currency,total';

export function csvCell(value: string): string {
  // Check equivalent spreadsheet prefixes without normalizing the source field.
  const probe = value.normalize('NFKC').replace(/^[\s\p{Cf}\p{Cc}]+/u, '');
  const literal = /^[=+@-]/.test(probe) || /^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + literal.replaceAll('"', '""') + '"';
}

type ExportRow = { id: string; revision: number; number: string; date: string; supplier: string; currency: string; total: string };

export async function exportInvoices(tx: Prisma.TransactionClient, tenant: string, after: string | undefined, limit: number) {
  const [access] = await tx.$queryRaw<{ granted: boolean }[]>`SELECT guard.begin_invoice_export() AS granted`;
  if (!access?.granted) throw failure(403, 'export_role_required');
  // Read the effective pointer and all exported fields in one statement snapshot.
  const rows = await tx.$queryRaw<ExportRow[]>`
    SELECT d.id, r.revision, snapshot.payload->>'invoiceNumber' AS number,
           to_char(r.invoice_date, 'YYYY-MM-DD') AS date, s.name AS supplier,
           r.currency, snapshot.payload->>'total' AS total
    FROM public.manual_documents d
    JOIN public.invoice_revisions r ON (r.tenant_id,r.invoice_id,r.revision) = (d.tenant_id,d.id,d.approved_revision)
    JOIN public.manual_drafts snapshot ON (snapshot.tenant_id,snapshot.document_id,snapshot.revision) = (r.tenant_id,r.invoice_id,r.revision)
    JOIN public.suppliers s ON (s.tenant_id,s.id) = (r.tenant_id,r.supplier_id)
    WHERE d.tenant_id = ${tenant}::uuid AND (${after ?? null}::uuid IS NULL OR d.id > ${after ?? null}::uuid)
    ORDER BY d.id LIMIT ${limit + 1}`;
  const page = rows.slice(0, limit);
  const records = page.map(row => [row.id, String(row.revision), row.number, row.date, row.supplier, row.currency, row.total]
    .map(csvCell).join(','));
  return { csv: [header, ...records].join('\r\n') + '\r\n', next: rows.length > limit ? page[limit - 1]!.id : null };
}
