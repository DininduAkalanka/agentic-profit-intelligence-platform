import { InvoiceWorkspace } from './invoice-workspace';
import './invoice.css';

export default function InvoicePageFrame({ documentId, tenantId }: { documentId?: string | undefined; tenantId?: string | undefined }) {
  return (
    <>
      <a href="#invoice-workspace" className="skip">Skip to invoice workspace</a>
      <header className="masthead">
        <div className="rail mast-inner">
          {/* A full page load lets the browser warn about unsaved changes. */}
          <a href="/" className="brand"><span className="brand-mark" aria-hidden="true" />ProfitGuard AI</a>
          <span className="mode"><i aria-hidden="true" />Local synthetic workspace</span>
        </div>
      </header>
      <main className="rail" id="invoice-workspace" tabIndex={-1}>
        <div className="title-row">
          <div><h1>Invoice workspace</h1><p className="intro">Enter, reconcile and review invoices.</p></div>
        </div>
        <InvoiceWorkspace initialDocumentId={documentId} initialTenantId={tenantId} />
      </main>
    </>
  );
}
