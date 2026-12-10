import { currencyScale, decimalText, type BaseUnit, type ComparisonResult, type Invoice, type Line } from '@profitguard/contracts';
import { Exact, Review, reviewReason, withinStorageRange } from './amounts.ts';
import { readInvoice, reconcile } from './reconcile.ts';
export { reconcileInvoice } from './reconcile.ts';

const units = {
  g: ['mass', '1'], kg: ['mass', '1000'], mL: ['volume', '1'], L: ['volume', '1000'], each: ['count', '1'],
} as const satisfies Record<BaseUnit, readonly [string, string]>;

export function quantityInBaseUnits(line: Line) {
  if (line.quantity === null || line.unit === null || line.baseUnit === null) throw new Review('unknown_quantity');
  let count = new Exact(line.quantity);
  let unit: BaseUnit;
  if (line.unit === 'pack') {
    if (!line.pack || new Exact(line.pack.factor).lte(0)) throw new Review('unknown_pack');
    count = count.times(line.pack.factor);
    unit = line.pack.unit;
  } else {
    if (line.pack) throw new Review('unexpected_pack_mapping');
    unit = line.unit;
  }
  if (!count.gt(0)) throw new Review('invalid_quantity');
  const [dimension, factor] = units[unit];
  const [baseDimension, baseFactor] = units[line.baseUnit];
  if (dimension !== baseDimension) throw new Review('incompatible_unit');
  return withinStorageRange(count.times(factor).div(baseFactor));
}

function observation(invoice: Invoice, lineId: string) {
  if (invoice.status !== 'approved' || invoice.kind !== 'purchase') throw new Review('not_approved_purchase');
  if (!invoice.currency || !invoice.date || !invoice.supplierId) throw new Review('unknown_basis');
  const lineIndex = invoice.lines.findIndex(line => line.id === lineId);
  const line = invoice.lines[lineIndex];
  if (!line || !line.productId) throw new Review('unknown_product');
  const quantity = quantityInBaseUnits(line);
  const totals = reconcile(invoice);
  if (!totals.lines) throw new Review(totals.reason);
  return { line, quantity, difference: totals.difference, cost: new Exact(totals.lines[lineIndex]!.comparableCost) };
}

/** Caller supplies the active, authorized revisions and a candidate earlier baseline.
 * History selection, membership and persistence belong to the application service. */
export function comparePurchases(baselineInput: unknown, baselineLineId: string,
  currentInput: unknown, currentLineId: string, thresholdPct = '5'): ComparisonResult {
  try {
    if (!decimalText.safeParse(thresholdPct).success) throw new Review('invalid_threshold');
    if (baselineInput === null) throw new Review('missing_baseline');
    const baseline = readInvoice(baselineInput), current = readInvoice(currentInput);
    if (baseline.tenantId !== current.tenantId || baseline.supplierId !== current.supplierId) throw new Review('different_party');
    if (baseline.currency !== current.currency) throw new Review('different_currency');
    const prior = observation(baseline, baselineLineId), now = observation(current, currentLineId);
    if (baseline.date! >= current.date! || baseline.revisionId === current.revisionId) throw new Review('baseline_not_earlier');
    if (prior.line.productId !== now.line.productId || prior.line.baseUnit !== now.line.baseUnit ||
        prior.line.taxTreatment !== now.line.taxTreatment) throw new Review('different_basis');
    if (prior.cost.isZero()) throw new Review('zero_baseline');

    // Compare fractions with exact products. Rounding is confined to returned display fields.
    const baselineProduct = prior.cost.times(now.quantity);
    const delta = now.cost.times(prior.quantity).minus(baselineProduct);
    const pctNumerator = delta.times(100);
    const currency = current.currency!;
    const costBasis = (o: typeof prior) => ({ netCost: o.cost.toFixed(currencyScale[currency]), baseQuantity: o.quantity.toFixed() });
    const estimatedImpact = withinStorageRange(delta.div(prior.quantity).toDP(currencyScale[currency]));
    const unitCost = (o: typeof prior) => withinStorageRange(o.cost.div(o.quantity).toDP(6)).toFixed(6);
    return { reason: null, comparison: {
      baselineRevisionId: baseline.revisionId, currentRevisionId: current.revisionId,
      baselineLineId, currentLineId, baseUnit: now.line.baseUnit!, currency,
      baselineCostBasis: costBasis(prior), currentCostBasis: costBasis(now),
      baselineUnitCost: unitCost(prior), currentUnitCost: unitCost(now),
      changePct: pctNumerator.div(baselineProduct).toFixed(2),
      estimatedImpact: estimatedImpact.toFixed(currencyScale[currency]),
      increaseAlert: delta.gt(0) && pctNumerator.gte(baselineProduct.times(thresholdPct)),
      baselineReconciliationDifference: prior.difference, currentReconciliationDifference: now.difference,
    } };
  } catch (error) {
    return { comparison: null, reason: reviewReason(error) };
  }
}
