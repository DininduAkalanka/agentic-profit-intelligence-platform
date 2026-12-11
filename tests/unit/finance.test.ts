import { describe, expect, it } from 'vitest';
import { compareCosts, unitCost, comparePurchases, reconcileInvoice } from '../../packages/financial-domain/src/index.ts';
import { readFileSync } from 'node:fs';
import { invoiceSchema, type Invoice } from '../../packages/contracts/src/schemas.ts';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const example = invoiceSchema.parse(JSON.parse(readFileSync('tests/fixtures/purchase-invoice.v1.json', 'utf8')));

function invoice(subtotal = '20.00', quantity: string | null = '1', date = '2026-11-01'): Invoice {
  const copy = structuredClone(example);
  Object.assign(copy, { date, total: subtotal, revisionId: id(date === example.date ? 10 : 11) });
  Object.assign(copy.lines[0]!, { subtotal, quantity });
  return copy;
}
function pair(a: unknown, b: unknown, threshold?: string) {
  return comparePurchases(a, id(3), b, id(3), threshold);
}
const current = () => invoice('72.00', '3', '2026-11-03');

describe('approved synthetic purchase examples', () => {
  it('FIN-01 compares extended line costs, returns source revisions and labels estimated impact', () => {
    expect(pair(invoice(), current())).toMatchObject({ comparison: {
      baselineUnitCost: '2.000000', currentUnitCost: '2.400000', changePct: '20.00',
      estimatedImpact: '12.00', currency: 'USD', baseUnit: 'kg', increaseAlert: true,
      baselineRevisionId: id(10), currentRevisionId: id(11),
    } });
  });

  it('FIN-02 normalizes 500 g and 1 kg to identical prices', () => {
    const a = invoice('1.00', '500'), b = invoice('2.00', '1', '2026-11-03');
    Object.assign(a.lines[0]!, { unit: 'g', pack: null });
    Object.assign(b.lines[0]!, { unit: 'kg', pack: null });
    expect(pair(a, b)).toMatchObject({ comparison: { changePct: '0.00', estimatedImpact: '0.00', increaseAlert: false } });
  });

  it('FIN-03 keeps currencies separate', () => {
    expect(pair(invoice(), { ...current(), currency: 'LKR' })).toEqual({ comparison: null, reason: 'different_currency' });
  });

  it('FIN-04 explains zero, missing and incompatible inputs', () => {
    expect(pair(invoice('0.00'), current()).reason).toBe('zero_baseline');
    expect(pair(invoice('20', null), current()).reason).toBe('unknown_quantity');
    const a = invoice();
    a.lines[0]!.baseUnit = 'mL';
    expect(pair(a, current()).reason).toBe('incompatible_unit');
    a.lines[0]!.pack = null;
    expect(pair(a, current()).reason).toBe('unknown_pack');
  });

  it('FIN-05 reconciles payable taxes and fees while excluding them from recoverable cost', () => {
    const a = invoice('20');
    Object.assign(a, { headerDiscount: '1', fees: '3', total: '52' });
    Object.assign(a.lines[0]!, { lineDiscount: '2', tax: '2' });
    a.lines.push({ ...a.lines[0]!, id: id(6), subtotal: '30', lineDiscount: '0', tax: '0' });
    expect(reconcileInvoice(a)).toMatchObject({ difference: '0.00', reason: null, lines: [
      { id: id(3), allocatedDiscount: '0.40', comparableCost: '17.60' },
      { id: id(6), allocatedDiscount: '0.60', comparableCost: '29.40' },
    ] });
    a.lines[0]!.taxTreatment = 'nonrecoverable';
    expect(reconcileInvoice(a).lines?.[0]?.comparableCost).toBe('19.60');
    a.lines[0]!.taxTreatment = null;
    expect(pair(a, current()).reason).toBe('unknown_tax');
  });
});

it('uses exact ratios at, above and below the 5% boundary even when displays coincide', () => {
  const a = invoice('200', '30000');
  Object.assign(a.lines[0]!, { unit: 'g', baseUnit: 'g', pack: null });
  for (const [amount, pct, alert] of [['210.01','5.01',true], ['210','5.00',true], ['209.99','5.00',false], ['190','-5.00',false]] as const) {
    const b = invoice(amount, '30000', '2026-11-03');
    Object.assign(b.lines[0]!, { unit: 'g', baseUnit: 'g', pack: null });
    expect(pair(a, b)).toMatchObject({ comparison: { changePct: pct, increaseAlert: alert } });
  }
});

it('requires evidence that the subtotal excludes freight', () => {
  for (const freightBasis of [null, 'included'] as const) {
    expect(pair(invoice(), { ...current(), freightBasis }).reason).toBe('unsupported_freight_basis');
  }
});

it('retains original comparison fractions when six-place displays round to zero', () => {
  const a = invoice('0.01', '100000'), b = invoice('0.02', '100000', '2026-11-03');
  for (const doc of [a, b]) Object.assign(doc.lines[0]!, { unit: 'g', baseUnit: 'g', pack: null });
  expect(pair(a, b)).toMatchObject({ comparison: {
    baselineCostBasis: { netCost: '0.01', baseQuantity: '100000' },
    currentCostBasis: { netCost: '0.02', baseQuantity: '100000' },
    baselineUnitCost: '0.000000', currentUnitCost: '0.000000', changePct: '100.00',
  } });
});

it('routes an oversized derived impact to review', () => {
  const a = invoice('99999999999999', '1'), b = invoice('1', '99999999999999', '2026-11-03');
  for (const doc of [a, b]) Object.assign(doc.lines[0]!, { unit: 'each', baseUnit: 'each', pack: null });
  expect(pair(a, b)).toEqual({ comparison: null, reason: 'numeric_overflow' });
});

it('allocates tied minor units by stable line ID, independent of input order', () => {
  const a = invoice('1');
  const first = a.lines[0]!;
  a.lines = [id(7), id(3), id(6)].map(lineId => ({ ...first, id: lineId }));
  Object.assign(a, { headerDiscount: '0.02', total: '2.98' });
  const allocations = () => Object.fromEntries(reconcileInvoice(a).lines!.map(l => [l.id, l.allocatedDiscount]));
  expect(allocations()).toEqual({ [id(3)]: '0.01', [id(6)]: '0.01', [id(7)]: '0.00' });
  a.lines.reverse();
  expect(allocations()[id(7)]).toBe('0.00');
});

it('exposes signed one-cent differences and blocks larger discrepancies', () => {
  const a = invoice();
  expect(reconcileInvoice({ ...a, total: '20.01' })).toMatchObject({ difference: '-0.01', reason: null });
  expect(reconcileInvoice({ ...a, total: '19.98' })).toMatchObject({ difference: '0.02', reason: 'total_mismatch', lines: null });
});

it('rejects mismatched identities, dates, revisions and unapproved inputs', () => {
  const a = invoice(), b = current();
  for (const field of ['tenantId', 'supplierId'] as const) {
    expect(pair(a, { ...b, [field]: id(20) }).comparison).toBeNull();
  }
  expect(pair(a, { ...b, date: a.date }).reason).toBe('baseline_not_earlier');
  expect(pair(b, a).reason).toBe('baseline_not_earlier');
  expect(pair(a, { ...b, status: 'superseded' }).reason).toBe('not_approved_purchase');
  expect(pair(a, { ...b, kind: 'return' }).reason).toBe('not_approved_purchase');
  b.lines[0]!.productId = id(22);
  expect(pair(a, b).comparison).toBeNull();
});

it('rejects malformed wire values, overflow, and unsupported scales without coercion', () => {
  for (const value of [1, '1e1', 'NaN', '01', '-2', '1.001', '123456789012345']) {
    expect(reconcileInvoice({ ...invoice(), total: value }).lines).toBeNull();
  }
  expect(pair(invoice(), { ...current(), date: '2026-02-31' }).comparison).toBeNull();
  expect(pair(invoice(), { ...current(), tenant: 'extra' }).comparison).toBeNull();
  expect(pair(invoice(), current(), '-5').comparison).toBeNull();
  expect(pair(invoice(), current(), '25')).toMatchObject({ comparison: { increaseAlert: false } });
});

it('compares stored costs exactly and gives a reason when it cannot', () => {
  const cost = (netCost: string, baseQuantity: string) => ({ netCost, baseQuantity });
  expect(compareCosts(cost('20.00', '10'), cost('72.00', '30'), 'USD'))
    .toEqual({ reason: null, comparison: { changePct: '20.00', estimatedImpact: '12.00', increaseAlert: true } });
  // Exactly 5% is an increase alert. Just below it is not, even where the display rounds to 5.00%.
  expect(compareCosts(cost('3.00', '3'), cost('1.05', '1'), 'USD').comparison).toMatchObject({ changePct: '5.00', increaseAlert: true });
  expect(compareCosts(cost('1000000.00', '1'), cost('1049999.99', '1'), 'USD').comparison).toMatchObject({ changePct: '5.00', increaseAlert: false });
  expect(compareCosts(cost('1.00', '3'), cost('2.00', '6'), 'LKR').comparison).toMatchObject({ changePct: '0.00', estimatedImpact: '0.00' });
  expect(compareCosts(null, cost('1.00', '1'), 'USD')).toEqual({ reason: 'missing_baseline', comparison: null });
  expect(compareCosts(cost('0.00', '1'), cost('1.00', '1'), 'USD').reason).toBe('zero_baseline');
  expect(compareCosts(cost('99999999999999.99', '0.000001'), cost('1.00', '99999999999999'), 'USD').reason).toBe('numeric_overflow');
  expect(unitCost(cost('1.00', '3'))).toBe('0.333333');
  expect(unitCost(cost('99999999999999.99', '0.000001'))).toBeNull();
});
