import type { Duplicate, Invoice } from './api';

export function DuplicateNotice({ invoice, duplicates, disabled, onOpen, onDistinct }: {
  invoice: Invoice; duplicates: Duplicate[]; disabled: boolean;
  onOpen: (documentId: string) => void; onDistinct: (duplicate: Duplicate) => void;
}) {
  return (
    <section className="invoice-card invoice-conflict" aria-labelledby="duplicate-heading">
      <h2 id="duplicate-heading">Possible duplicate</h2>
      <p>This draft has the same supplier, invoice number, currency and total as an approved invoice. Compare them. Reject this draft if it is the same purchase.</p>
      {duplicates.map(duplicate => <div className="invoice-duplicate" key={duplicate.documentId}>
        <table>
          <thead><tr><td /><th scope="col">This draft</th><th scope="col">Approved</th></tr></thead>
          <tbody>
            <tr><th scope="row">Number</th><td>{invoice.draft?.invoiceNumber}</td><td>{duplicate.invoiceNumber}</td></tr>
            <tr><th scope="row">Date</th><td>{invoice.draft?.date ?? 'Unknown'}</td><td>{duplicate.date}</td></tr>
            <tr><th scope="row">Total</th><td>{invoice.draft?.currency} {invoice.draft?.total}</td><td>{duplicate.currency} {duplicate.total}</td></tr>
            <tr><th scope="row">Lines</th><td>{invoice.draft?.lines.length}</td><td>{duplicate.lines}</td></tr>
          </tbody>
        </table>
        {duplicate.distinctReason !== null && <p className="invoice-muted">Marked as different: {duplicate.distinctReason}</p>}
        <div className="invoice-actions">
          <button type="button" className="invoice-button" disabled={disabled} onClick={() => onOpen(duplicate.documentId)}>Open approved invoice</button>
          {duplicate.distinctReason === null &&
            <button type="button" className="invoice-button" disabled={disabled} onClick={() => onDistinct(duplicate)}>Mark as different</button>}
        </div>
      </div>)}
    </section>
  );
}
