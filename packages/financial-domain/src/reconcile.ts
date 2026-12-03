import { currencyScale, invoiceSchema, type Invoice } from '@profitguard/contracts';
import type { Decimal } from 'decimal.js';
import { amount, Exact, Review, reviewReason, withinStorageRange } from './amounts.ts';

export function readInvoice(raw: unknown): Invoice {
  if (raw && typeof raw === 'object' && 'lines' in raw && Array.isArray(raw.lines) && raw.lines.length > 1000) {
    throw new Review('invalid_invoice');
  }
  const result = invoiceSchema.safeParse(raw);
  if (!result.success) throw new Review('invalid_invoice');
  return result.data;
}

type WeightedLine = { id: string; weight: Decimal };

function allocate(discount: Decimal, entries: WeightedLine[], scale: number) {
  const shares = new Map(entries.map(entry => [entry.id, new Exact(0)]));
  if (discount.isZero()) return shares;
  const weight = entries.reduce((sum, entry) => sum.plus(entry.weight), new Exact(0));
  if (discount.gt(weight)) throw new Review('discount_exceeds_subtotal');
  const minorFactor = new Exact(10).pow(scale);
  const totalMinor = discount.times(minorFactor);
  let remaining = totalMinor;
  const ranked = entries.filter(entry => entry.weight.gt(0)).map(entry => {
    const numerator = totalMinor.times(entry.weight);
    const whole = numerator.divToInt(weight);
    shares.set(entry.id, whole.div(minorFactor));
    remaining = remaining.minus(whole);
    return { id: entry.id, remainder: numerator.mod(weight) };
  });
  ranked.sort((a, b) => b.remainder.cmp(a.remainder) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cent = new Exact(1).div(minorFactor);
  for (const entry of ranked) {
    if (remaining.isZero()) break;
    shares.set(entry.id, shares.get(entry.id)!.plus(cent));
    remaining = remaining.minus(1);
  }
  return shares;
}

export function reconcile(invoice: Invoice) {
  if (invoice.freightBasis !== 'excluded') throw new Review('unsupported_freight_basis');
  if (!invoice.currency) throw new Review('unknown_currency');
  const scale = currencyScale[invoice.currency];
  const headerDiscount = amount(invoice.headerDiscount, scale);
  const entries = invoice.lines.map(line => {
    const subtotal = amount(line.subtotal, scale);
    if (!headerDiscount.isZero() && line.discountEligible === null) throw new Review('unknown_discount_basis');
    return { id: line.id, weight: line.discountEligible ? subtotal : new Exact(0) };
  });
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Review('duplicate_line_id');
  const shares = allocate(headerDiscount, entries, scale);
  let payable = amount(invoice.fees, scale);
  const lines = invoice.lines.map(line => {
    if (!line.taxTreatment || line.tax === null) throw new Review('unknown_tax');
    const allocated = shares.get(line.id)!;
    const net = amount(line.subtotal, scale).minus(amount(line.lineDiscount, scale)).minus(allocated);
    if (net.isNegative()) throw new Review('discount_exceeds_subtotal');
    const tax = amount(line.tax, scale);
    payable = payable.plus(net).plus(tax);
    const cost = line.taxTreatment === 'nonrecoverable' ? net.plus(tax) : net;
    return { id: line.id, allocatedDiscount: allocated.toFixed(scale), comparableCost: withinStorageRange(cost).toFixed(scale) };
  });
  const difference = payable.minus(amount(invoice.total, scale));
  const differenceText = difference.toFixed(scale);
  if (difference.abs().gt(new Exact(10).pow(-scale))) {
    return { reason: 'total_mismatch' as const, difference: differenceText, lines: null };
  }
  return { reason: null, difference: differenceText, lines };
}

export function reconcileInvoice(raw: unknown) {
  try {
    return reconcile(readInvoice(raw));
  } catch (error) {
    return { reason: reviewReason(error), difference: null, lines: null };
  }
}
