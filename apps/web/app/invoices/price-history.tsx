'use client';

import { useState, type FormEvent } from 'react';
import { byName, type BaseUnit, type Currency, type Page, type Product, type Supplier } from './api';

type Source = { lineId: string; invoiceId: string; invoiceNumber: string; date: string; unitCost: string | null };
export type Price = Source & {
  supplier: { id: string; name: string };
  product: { id: string; name: string };
  currency: Currency;
  baseUnit: BaseUnit;
  taxTreatment: 'recoverable' | 'nonrecoverable';
  reason: string | null;
  comparison: { baseline: Source; changePct: string; estimatedImpact: string; increaseAlert: boolean } | null;
};

const noComparison: Record<string, string> = {
  missing_baseline: 'No earlier purchase to compare.',
  zero_baseline: 'The earlier purchase was free, so there is no comparison.',
};

// The API sends six decimals. Show at least two.
const price = (unitCost: string | null) => unitCost?.replace(/0{1,4}$/, '') ?? 'unavailable';
const unsigned = (value: string) => value.replace('-', '');

function Change({ item, comparison }: { item: Price; comparison: NonNullable<Price['comparison']> }) {
  const { changePct, estimatedImpact, increaseAlert } = comparison;
  if (/^-?0\.00$/.test(changePct)) return <span className="invoice-badge">No change</span>;
  const down = changePct.startsWith('-');
  return <>
    <span className={'invoice-badge' + (increaseAlert ? ' invoice-badge--rejected' : '')}>{down ? 'Down' : 'Up'} {unsigned(changePct)}%</span>
    <span>Estimated {down ? 'lower' : 'extra'} cost for this purchase: {item.currency} {unsigned(estimatedImpact)}</span>
  </>;
}

export function PriceDetails({ item, disabled, onOpen }: { item: Price; disabled: boolean; onOpen: ((invoiceId: string) => void) | null }) {
  const invoiceName = (source: Source) => onOpen
    ? <button type="button" className="invoice-link" disabled={disabled} onClick={() => onOpen(source.invoiceId)}>invoice {source.invoiceNumber}</button>
    : <>invoice {source.invoiceNumber}</>;

  return <>
    <div className="invoice-section-head">
      <strong>{item.product.name}</strong>
      <strong>{item.currency} {price(item.unitCost)} per {item.baseUnit}</strong>
    </div>
    <p>{item.supplier.name}, {item.date}, {invoiceName(item)}</p>
    {item.comparison
      ? <>
        <p className="invoice-price-change"><Change item={item} comparison={item.comparison} /></p>
        <p className="invoice-muted">Before: {item.currency} {price(item.comparison.baseline.unitCost)} per {item.baseUnit} on {item.comparison.baseline.date}, {invoiceName(item.comparison.baseline)}</p>
      </>
      : <p className="invoice-muted">{noComparison[item.reason ?? ''] ?? 'The amounts are too large to compare.'}</p>}
    {item.taxTreatment === 'nonrecoverable' && <p className="invoice-muted">Includes tax that cannot be recovered.</p>}
  </>;
}

export function PriceHistory({ suppliers, products, disabled, load, onOpen }: {
  suppliers: Supplier[]; products: Product[]; disabled: boolean;
  load: (filter: string, cursor: string | null) => Promise<Page<Price> | null>;
  onOpen: ((invoiceId: string) => void) | null;
}) {
  const [supplierId, setSupplierId] = useState('');
  const [productId, setProductId] = useState('');
  const [shown, setShown] = useState<{ filter: string; page: Page<Price> } | null>(null);

  async function show(event: FormEvent) {
    event.preventDefault();
    const filter = new URLSearchParams({ ...(supplierId ? { supplierId } : {}), ...(productId ? { productId } : {}) }).toString();
    const page = await load(filter, null);
    if (page) setShown({ filter, page });
  }

  async function more() {
    if (!shown) return;
    const next = await load(shown.filter, shown.page.nextCursor);
    if (next) setShown({ ...shown, page: { items: [...shown.page.items, ...next.items], nextCursor: next.nextCursor } });
  }

  return <>
    <p className="invoice-muted">What you paid per unit on approved invoices, compared with the last earlier purchase from the same supplier.</p>
    <form className="invoice-catalog-form" onSubmit={show}>
      <label className="invoice-field"><span>Price supplier</span>
        <select value={supplierId} onChange={event => setSupplierId(event.target.value)} disabled={disabled}>
          <option value="">All suppliers</option>
          {byName(suppliers).map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="invoice-field"><span>Price product</span>
        <select value={productId} onChange={event => setProductId(event.target.value)} disabled={disabled}>
          <option value="">All products</option>
          {byName(products).map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      <button type="submit" className="invoice-button" disabled={disabled}>Show prices</button>
    </form>
    {shown && (shown.page.items.length === 0
      ? <p className="invoice-muted">No approved purchases match.</p>
      : <ul className="invoice-prices" aria-label="Prices">
        {shown.page.items.map(item => <li key={item.lineId}>
          <PriceDetails item={item} disabled={disabled} onOpen={onOpen} />
        </li>)}
      </ul>)}
    {shown?.page.nextCursor && <button type="button" className="invoice-button" disabled={disabled} onClick={() => void more()}>More prices</button>}
  </>;
}
