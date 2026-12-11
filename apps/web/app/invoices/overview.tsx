'use client';

import { useState, type FormEvent } from 'react';
import { byName, type Currency, type Supplier } from './api';

export type Dashboard = {
  asOf: string;
  spend: { currency: Currency; invoices: number; total: string }[];
  pendingReview: number | null;
  openAlerts: { count: number; more: boolean };
  recent: { invoiceId: string; invoiceNumber: string; date: string; supplier: string; currency: Currency; total: string }[];
};

// Amounts stay decimal strings. This only adds the separators.
const grouped = (amount: string) => amount.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function Overview({ data, stale, suppliers, disabled, onFilter, onAlerts, onOpen }: {
  data: Dashboard | null; stale: boolean; suppliers: Supplier[]; disabled: boolean;
  onFilter: (filter: string) => void; onAlerts: () => void; onOpen: ((invoiceId: string) => void) | null;
}) {
  const [filter, setFilter] = useState({ supplierId: '', from: '', to: '' });
  const set = (key: keyof typeof filter) => (event: { target: { value: string } }) => {
    const { value } = event.target;
    setFilter(previous => ({ ...previous, [key]: value }));
  };

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    onFilter(new URLSearchParams(Object.entries(filter).filter(([, value]) => value)).toString());
  }

  return <>
    {stale && <p className="invoice-alert invoice-overview-stale">These figures could not be refreshed and may be out of date. Choose Update to try again.</p>}
    <form className="invoice-catalog-form" onSubmit={onSubmit}>
      <label className="invoice-field"><span>Overview supplier</span>
        <select value={filter.supplierId} onChange={set('supplierId')} disabled={disabled}>
          <option value="">All suppliers</option>
          {byName(suppliers).map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="invoice-field"><span>From</span>
        <input type="date" value={filter.from} max={filter.to || undefined} onChange={set('from')} disabled={disabled} />
      </label>
      <label className="invoice-field"><span>To</span>
        <input type="date" value={filter.to} min={filter.from || undefined} onChange={set('to')} disabled={disabled} />
      </label>
      <button type="submit" className="invoice-button" disabled={disabled}>Update</button>
    </form>
    {!data ? !stale && <p className="invoice-muted">Loading figures…</p> : <>
      <dl className="invoice-figures">
        {data.spend.length === 0 && <div><dt>Spending</dt><dd>None yet<small>No approved invoices match.</small></dd></div>}
        {data.spend.map(item => <div key={item.currency}>
          <dt>Spending in {item.currency}</dt>
          <dd>{grouped(item.total)}<small>{item.invoices} approved {item.invoices === 1 ? 'invoice' : 'invoices'}</small></dd>
        </div>)}
        <div>
          <dt>Open price alerts</dt>
          <dd>{data.openAlerts.count}{data.openAlerts.more && '+'}
            {data.openAlerts.count > 0 && <button type="button" className="invoice-link" onClick={onAlerts}>See alerts</button>}</dd>
        </div>
        {data.pendingReview !== null && <div><dt>Waiting for review</dt><dd>{data.pendingReview}<small>All dates and suppliers</small></dd></div>}
      </dl>
      {data.recent.length > 0 && <>
        <h3>Latest approvals</h3>
        <ul className="invoice-prices" aria-label="Latest approvals">
          {data.recent.map(item => <li key={item.invoiceId}>
            <div className="invoice-section-head">
              {onOpen
                ? <button type="button" className="invoice-link" disabled={disabled} onClick={() => onOpen(item.invoiceId)}>{item.invoiceNumber}</button>
                : <strong>{item.invoiceNumber}</strong>}
              <strong>{item.currency} {grouped(item.total)}</strong>
            </div>
            <p className="invoice-muted">{item.supplier}, {item.date}</p>
          </li>)}
        </ul>
      </>}
      <p className="invoice-muted">Spending is the total of approved invoices. It is not profit. Updated {new Date(data.asOf).toLocaleString()}.</p>
    </>}
  </>;
}
