import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Sample invoice' };

export const dynamic = 'force-dynamic';

const invoice = {
  number: 'INV-001',
  supplier: 'Supplier Demo A',
  date: '01 Nov 2026',
  dateISO: '2026-11-01',
  dueDate: null,
  item: 'Rice',
  pack: '1 × 10 kg',
  currency: 'USD',
  total: '20.00',
} as const;

export default function Home() {
  return (
    <>
      <a className="skip" href="#review">Skip to invoice review</a>
      <header className="masthead">
        <div className="rail mast-inner">
          <a className="brand" href="/"><span className="brand-mark" aria-hidden="true" />ProfitGuard AI</a>
          <span className="mode"><i aria-hidden="true" />Synthetic demo</span>
        </div>
      </header>
      <main id="review" tabIndex={-1} className="rail">
        <div className="title-row">
          <div><h1>Invoice review</h1><p className="intro">Compare the captured fields with the sample invoice.</p></div>
          <span className="status">Needs review</span>
        </div>
        <div className="workspace">
          <section className="source" aria-labelledby="source-heading">
            <div className="section-bar"><h2 id="source-heading">Source preview</h2><span>Page 1 of 1</span></div>
            <div className="desk">
              <article className="paper" aria-label="Synthetic supplier invoice">
                <header className="paper-head">
                  <div><p className="supplier">{invoice.supplier}</p><p className="paper-label">Supplier invoice</p></div>
                  <span className="doc-mark" aria-hidden="true">A</span>
                </header>
                <div className="paper-meta">
                  <div><p className="paper-label">Invoice number</p><p className="mono">{invoice.number}</p></div>
                  <div><p className="paper-label">Issued</p><time dateTime={invoice.dateISO}>{invoice.date}</time></div>
                </div>
                <table><caption className="sr-only">Invoice line items in USD</caption>
                  <thead><tr><th scope="col">Item</th><th scope="col">Pack</th><th scope="col">Amount</th></tr></thead>
                  <tbody><tr><td>{invoice.item}</td><td>{invoice.pack}</td><td>{invoice.total}</td></tr></tbody>
                </table>
                <div className="total"><span>Invoice total</span><strong>{invoice.currency} {invoice.total}</strong></div>
              </article>
            </div>
          </section>
          <section className="fields" aria-labelledby="fields-heading">
            <div className="fields-head"><h2 id="fields-heading">Invoice details</h2><p>Read-only sample</p></div>
            <dl>
              <div><dt>Supplier</dt><dd>{invoice.supplier}</dd></div>
              <div><dt>Invoice number</dt><dd className="mono">{invoice.number}</dd></div>
              <div><dt>Invoice date</dt><dd><time dateTime={invoice.dateISO}>{invoice.date}</time></dd></div>
              <div><dt>Due date</dt><dd className="unknown">{invoice.dueDate ?? 'Unknown'}</dd></div>
              <div className="amount-row"><dt>Invoice total</dt><dd>{invoice.currency} {invoice.total}</dd></div>
            </dl>
            <details><summary>Why is the due date unknown?</summary><p>The source has no due date.</p></details>
          </section>
        </div>
        <p className="mb-10"><a className="font-semibold underline underline-offset-4" href="/invoices">Open the manual invoice workspace</a></p>
      </main>
    </>
  );
}
