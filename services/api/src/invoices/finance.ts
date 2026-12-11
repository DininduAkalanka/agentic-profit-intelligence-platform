import { createHash } from 'node:crypto';
import type { BaseUnit, Invoice } from '@profitguard/contracts';
import type { Draft } from '@profitguard/contracts/manual-review';
import { quantityInBaseUnits, reconcileInvoice } from '@profitguard/financial-domain';
import type { Prisma } from '../generated/prisma/client.js';

function lineId(draftId: string, position: number) {
  const digest = createHash('sha256').update(draftId + '/' + position).digest('hex');
  // The discount allocator breaks ties by line ID. Preserve source order across revisions.
  const order = position.toString(16).padStart(2, '0');
  return order + digest.slice(2, 8) + '-' + digest.slice(8, 12) + '-8' + digest.slice(13, 16) +
    '-8' + digest.slice(17, 20) + '-' + digest.slice(20, 32);
}

function unavailable(reason: string, difference: string | null = null) {
  return { reason, difference, approvedLines: null };
}

export async function evaluateDraft(tx: Prisma.TransactionClient, tenantId: string, draftId: string, draft: Draft | null) {
  if (!draft?.supplierId || !draft.invoiceNumber || !draft.date || !draft.lines.length) {
    return unavailable('incomplete_draft');
  }
  const productIds = draft.lines.flatMap(line => line.productId ? [line.productId] : []);
  const mappingIds = draft.lines.flatMap(line => line.mappingId ? [line.mappingId] : []);
  const supplier = await tx.supplier.findUnique({ where: { tenantId_id: { tenantId, id: draft.supplierId } }, select: { id: true } });
  const products = await tx.product.findMany({ where: { tenantId, id: { in: productIds } }, select: { id: true, baseUnit: true } });
  const mappings = await tx.unitMapping.findMany({ where: { tenantId, supplierId: draft.supplierId, id: { in: mappingIds } },
    select: { id: true, productId: true, baseUnitsPerPack: true } });
  if (!supplier) return unavailable('supplier_unavailable');
  const productIndex = new Map(products.map(product => [product.id, product.baseUnit as BaseUnit]));
  const mappingIndex = new Map(mappings.map(mapping => [mapping.id, mapping]));
  const invoice: Invoice = {
    tenantId, supplierId: supplier.id, revisionId: draftId, kind: 'purchase', status: 'draft',
    date: draft.date, currency: draft.currency, freightBasis: draft.freightBasis,
    fees: draft.fees, headerDiscount: draft.headerDiscount, total: draft.total,
    lines: draft.lines.map(({ mappingId, ...line }, index) => {
      const baseUnit = line.productId ? productIndex.get(line.productId) ?? null : null;
      const mapping = mappingId ? mappingIndex.get(mappingId) : undefined;
      const pack = baseUnit && mapping?.productId === line.productId
        ? { mappingId: mapping.id, unit: baseUnit, factor: mapping.baseUnitsPerPack.toFixed() } : null;
      return { ...line, id: lineId(draftId, index), baseUnit, pack };
    }),
  };
  const totals = reconcileInvoice(invoice);
  if (!totals.lines) return unavailable(totals.reason, totals.difference);
  const approvedLines = [];
  for (const [index, line] of invoice.lines.entries()) {
    if (!line.productId || !line.baseUnit) return unavailable('product_unavailable', totals.difference);
    if (draft.lines[index]?.mappingId && !line.pack) return unavailable('mapping_unavailable', totals.difference);
    const { quantity, unit, subtotal, lineDiscount, discountEligible, tax, taxTreatment } = line;
    try {
      const baseQuantity = quantityInBaseUnits(line).toFixed();
      if (quantity === null || !unit || subtotal === null || lineDiscount === null || tax === null || !taxTreatment) {
        return unavailable('incomplete_draft', totals.difference);
      }
      const { comparableCost, allocatedDiscount } = totals.lines[index]!;
      approvedLines.push({ id: line.id, position: index, productId: line.productId, mappingId: line.pack?.mappingId ?? null,
        quantity, unit, baseUnit: line.baseUnit, baseQuantity,
        subtotal, lineDiscount, allocatedDiscount, discountEligible, tax, taxTreatment, netCost: comparableCost });
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
      return unavailable(error.code, totals.difference);
    }
  }
  return { reason: null, difference: totals.difference, approvedLines };
}
