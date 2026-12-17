'use client';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

// A short tour of the product with made-up example data. Tabs follow the WAI-ARIA pattern: arrow keys move between them.
type Tab = { id: string; label: string; title: string; text: string; screen: ReactNode };

const tabs: Tab[] = [
  { id: 'history', label: 'Price history', title: 'Every price, with the invoice behind it',
    text: 'Approved prices are compared per kilo, litre or item for the same supplier and product, so a bigger pack never hides a rise.',
    screen: (
      <table className="mini-table">
        <caption>Basmati rice from Fresh Farm Foods</caption>
        <thead><tr><th scope="col">Date</th><th scope="col">Invoice</th><th scope="col">Paid</th><th scope="col">Per kg</th><th scope="col">Change</th></tr></thead>
        <tbody>
          <tr><td>6 Oct</td><td>FF-0951</td><td>60.00</td><td>2.40</td><td>First price</td></tr>
          <tr><td>3 Nov</td><td>FF-0987</td><td>60.00</td><td>2.40</td><td>No change</td></tr>
          <tr className="mini-rise"><td>15 Dec</td><td>FF-1042</td><td>63.00</td><td>2.52</td><td>+5.0%</td></tr>
        </tbody>
      </table>
    ) },
  { id: 'alerts', label: 'Price alerts', title: 'Rises of 5% or more, waiting for a decision',
    text: 'Acknowledge a rise you accept, or dismiss one that needs no action. The reason stays with the alert for your team.',
    screen: (
      <ul className="mini-alerts">
        <li><div><strong>Basmati rice</strong><span>2.40 → 2.52 per kg</span></div><em className="mini-rise-text">+5.0%</em><b className="mini-tag mini-open">Open</b></li>
        <li><div><strong>Cooking oil</strong><span>2.95 → 3.10 per L</span><small>“New season price, agreed with the supplier.”</small></div><em className="mini-rise-text">+5.1%</em><b className="mini-tag">Acknowledged</b></li>
      </ul>
    ) },
  { id: 'duplicates', label: 'Duplicate check', title: 'The same bill never slips through twice',
    text: 'If an invoice has the same supplier, number, total and currency as one already approved, approval waits until someone checks it.',
    screen: (
      <div className="mini-duplicate">
        <p className="mini-duplicate-title">This may repeat an approved invoice</p>
        <p>FF-1042 from Fresh Farm Foods, USD 112.40, approved on 15 Dec.</p>
        <div className="mini-duplicate-actions" aria-hidden="true"><span>Open the approved invoice</span><span>Mark as different</span></div>
      </div>
    ) },
  { id: 'overview', label: 'Overview', title: 'Where the month stands, at a glance',
    text: 'Approved spending by currency, invoices waiting for review, open price alerts and the latest approvals.',
    screen: (
      <dl className="mini-overview">
        <div><dt>Approved this month</dt><dd>USD 2,418.75</dd><p>31 invoices</p></div>
        <div><dt>Waiting for review</dt><dd>3</dd><p>invoices</p></div>
        <div><dt>Open price alerts</dt><dd>1</dd><p>Basmati rice</p></div>
      </dl>
    ) },
];

export function Explorer() {
  const [active, setActive] = useState(0);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : step === undefined ? null : (active + step + tabs.length) % tabs.length;
    if (next === null) return;
    event.preventDefault();
    setActive(next);
    buttons.current[next]?.focus();
  };
  const tab = tabs[active]!;
  return (
    <div className="explorer">
      <div className="explorer-tabs" role="tablist" aria-label="Parts of ProfitGuard" onKeyDown={move}>
        {tabs.map((item, index) => (
          <button key={item.id} ref={element => { buttons.current[index] = element; }} type="button" role="tab" id={'tab-' + item.id}
            aria-selected={index === active} aria-controls={'panel-' + item.id} tabIndex={index === active ? 0 : -1}
            onClick={() => setActive(index)}>{item.label}</button>
        ))}
      </div>
      <div className="explorer-panel" role="tabpanel" id={'panel-' + tab.id} aria-labelledby={'tab-' + tab.id}>
        <div className="explorer-copy">
          <h3>{tab.title}</h3>
          <p>{tab.text}</p>
        </div>
        <div className="explorer-screen">
          {tab.screen}
          <p className="explorer-note">Example data</p>
        </div>
      </div>
    </div>
  );
}
