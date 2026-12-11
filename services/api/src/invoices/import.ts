import { createHash, randomUUID } from 'node:crypto';
import { documentImport, type Draft, type ImportError } from '@profitguard/contracts/manual-review';
import type { Prisma } from '../generated/prisma/client.js';
import { failure } from '../tenancy/access.js';
import { ImportRejected, readInvoices, type ImportedInvoice } from './csv.js';
import { once, operationLock, requireReviewer } from './review.js';

type Tx = Prisma.TransactionClient;
type Match = { name: string; id: string };

async function matchNames(tx: Tx, tenantId: string, invoices: ImportedInvoice[]) {
  const distinct = (names: (string | null)[]) => [...new Set(names.filter(name => name !== null))];
  const suppliers = await tx.$queryRaw<Match[]>`SELECT q.name, s.id FROM unnest(${distinct(invoices.map(invoice => invoice.supplier))}::text[]) AS q(name)
    JOIN public.suppliers s ON s.tenant_id = ${tenantId}::uuid AND guard.catalog_key(s.name) = guard.catalog_key(q.name)`;
  const products = await tx.$queryRaw<Match[]>`SELECT q.name, p.id
    FROM unnest(${distinct(invoices.flatMap(invoice => invoice.lines.map(line => line.product)))}::text[]) AS q(name)
    JOIN public.products p ON p.tenant_id = ${tenantId}::uuid AND guard.catalog_key(p.name) = guard.catalog_key(q.name)`;
  const index = (matches: Match[]) => new Map(matches.map(match => [match.name, match.id]));
  return { suppliers: index(suppliers), products: index(products) };
}

const packKey = (...parts: string[]) => JSON.stringify(parts);

async function matchPacks(tx: Tx, tenantId: string, wanted: { supplierId: string; productId: string; label: string }[]) {
  if (!wanted.length) return new Map<string, string>();
  const rows = await tx.$queryRaw<{ supplierId: string; productId: string; label: string; id: string }[]>`
    SELECT DISTINCT ON (q.supplier, q.product, q.label) q.supplier AS "supplierId", q.product AS "productId", q.label, m.id
    FROM unnest(${wanted.map(pack => pack.supplierId)}::uuid[], ${wanted.map(pack => pack.productId)}::uuid[], ${wanted.map(pack => pack.label)}::text[])
      AS q(supplier, product, label)
    JOIN public.unit_mappings m ON (m.tenant_id, m.supplier_id, m.product_id) = (${tenantId}::uuid, q.supplier, q.product)
      AND guard.catalog_key(m.label) = guard.catalog_key(q.label)
    ORDER BY q.supplier, q.product, q.label, m.version DESC`;
  return new Map(rows.map(row => [packKey(row.supplierId, row.productId, row.label), row.id]));
}

async function buildDrafts(tx: Tx, tenantId: string, invoices: ImportedInvoice[]) {
  const { suppliers, products } = await matchNames(tx, tenantId, invoices);
  const wanted = invoices.flatMap(invoice => invoice.lines.flatMap(line => {
    const supplierId = suppliers.get(invoice.supplier ?? ''), productId = products.get(line.product ?? '');
    return supplierId && productId && line.pack ? [{ supplierId, productId, label: line.pack }] : [];
  }));
  const packs = await matchPacks(tx, tenantId, wanted);
  const errors: ImportError[] = [];
  const drafts = invoices.map(({ reference, row, supplier, lines, ...fields }) => {
    const supplierId = supplier === null ? null : suppliers.get(supplier) ?? null;
    if (supplier !== null && !supplierId) errors.push({ row, column: 'supplier', code: 'unknown_supplier' });
    const draft: Draft = { ...fields, supplierId, lines: lines.map(({ row: lineRow, product, pack, ...line }) => {
      const productId = product === null ? null : products.get(product) ?? null;
      if (product !== null && !productId) errors.push({ row: lineRow, column: 'product', code: 'unknown_product' });
      const mappingId = pack && supplierId && productId ? packs.get(packKey(supplierId, productId, pack)) ?? null : null;
      // A missing supplier or product is reported on its own, so the pack is checked once both are known.
      if (pack && !mappingId && (supplierId || supplier === null) && (productId || product === null)) {
        errors.push({ row: lineRow, column: 'pack_name', code: 'unknown_pack' });
      }
      return { ...line, productId, mappingId };
    }) };
    return { id: randomUUID(), reference, row, lastRow: lines.at(-1)!.row, draft };
  });
  if (errors.length) throw new ImportRejected(errors);
  return drafts;
}

export async function importInvoices(tx: Tx, tenantId: string, key: string, bytes: Buffer, repeat: boolean) {
  await requireReviewer(tx, true);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    return await once(tx, tenantId, { operation: 'import', key, input: { sha256, repeat } }, documentImport.parse, async () => {
      await operationLock(tx, 'csv-import/' + tenantId + '/' + sha256);
      const earlier = await tx.manualReceipt.findFirst({ where: { tenantId, operation: 'import', response: { path: ['sha256'], equals: sha256 } }, select: { key: true } });
      if (earlier && !repeat) throw failure(409, 'duplicate_file');
      const drafts = await buildDrafts(tx, tenantId, readInvoices(bytes));
      await tx.manualDocument.createMany({ data: drafts.map(({ id, draft }) => ({ id, tenantId, invoiceNumber: draft.invoiceNumber })) });
      await tx.manualDraft.createMany({ data: drafts.map(({ id, draft }) => ({ tenantId, documentId: id, revision: 1, payload: draft })) });
      const reasons = drafts.map(({ row, lastRow }) => `CSV import sha256 ${sha256}, rows ${row} to ${lastRow}`);
      await tx.$executeRaw`SELECT guard.record_manual_event(x.id,'manual_created',1,x.reason)
        FROM unnest(${drafts.map(({ id }) => id)}::uuid[], ${reasons}::text[]) AS x(id, reason)`;
      return { sha256, documents: drafts.map(({ id, reference, draft }) => ({ documentId: id, reference, lines: draft.lines.length })) };
    });
  } catch (error) {
    if (error instanceof ImportRejected) throw failure(422, 'invalid_csv', undefined, { errors: error.errors });
    throw error;
  }
}
