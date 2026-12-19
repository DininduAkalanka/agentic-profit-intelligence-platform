'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { CsvImport, type ImportOutcome } from './csv-import';
import { DraftEditor } from './draft-editor';
import { DuplicateNotice } from './duplicate-notice';
import { Overview, type Dashboard } from './overview';
import { PriceAlerts, type Alert, type AlertDecision, type AlertStatus } from './price-alerts';
import { PriceHistory, type Price } from './price-history';
import { SourceUpload } from './source-upload';
import { TeamSettings } from './team-settings';
import { checkDelay, evidenceLabel, jobLabel, sourceLabel, waitingForFile } from './source-format';
import {
  ApiFailure, api, apiCsv, baseUnits, byName, documentPath, message, nextPage, statusLabel, tenantPath,
  type BaseUnit, type Currency, type Draft, type Duplicate, type Invoice, type SourceType, type Pack, type PackInput, type Page, type Product, type Summary, type Supplier, type Workspace,
} from './api';

type Catalog = { suppliers: Page<Supplier>; products: Page<Product> };
type ReviewAction = 'approve' | 'reject' | 'amend' | 'distinct';
const actionLabels: Record<ReviewAction, string> = {
  approve: 'Approve invoice', reject: 'Reject draft', amend: 'Start amendment', distinct: 'Mark as different',
};
const emptyPage = { items: [], nextCursor: null };

function appendPage<T extends { id: string } | { documentId: string }>(previous: Page<T>, next: Page<T>): Page<T> {
  const identify = (item: T) => 'id' in item ? item.id : item.documentId;
  const ids = new Set(previous.items.map(identify));
  return { items: [...previous.items, ...next.items.filter(item => !ids.has(identify(item)))], nextCursor: next.nextCursor };
}

function CatalogForm({ product, disabled, submit }: {
  product?: boolean; disabled: boolean; submit: (name: string, baseUnit?: BaseUnit) => Promise<boolean>;
}) {
  const [name, setName] = useState('');
  const [unit, setUnit] = useState<BaseUnit | ''>('');
  const kind = product ? 'product' : 'supplier';

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || (product && !unit)) return;
    if (await submit(name.trim(), unit || undefined)) {
      setName('');
      setUnit('');
    }
  }

  return (
    <form className="invoice-catalog-form" onSubmit={onSubmit}>
      <label className="invoice-field"><span>{product ? 'Product name' : 'Supplier name'}</span>
        <input value={name} onChange={event => setName(event.target.value)} maxLength={120} required disabled={disabled} />
      </label>
      {product && <label className="invoice-field"><span>Product base unit</span>
        <select value={unit} onChange={event => setUnit(event.target.value as BaseUnit | '')} required disabled={disabled}>
          <option value="">Choose a unit</option>
          {baseUnits.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>}
      <button type="submit" className="invoice-button" disabled={disabled}>Add {kind}</button>
    </form>
  );
}

function PackForm({ catalog, disabled, submit }: { catalog: Catalog; disabled: boolean; submit: (input: PackInput) => Promise<boolean> }) {
  const empty = { supplierId: '', productId: '', label: '', baseUnitsPerPack: '', evidence: '' };
  const [input, setInput] = useState(empty);
  const unit = catalog.products.items.find(product => product.id === input.productId)?.baseUnit;
  const set = (key: keyof typeof empty) => (event: { target: { value: string } }) => {
    const { value } = event.target;
    setInput(previous => ({ ...previous, [key]: value }));
  };

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const label = input.label.trim(), evidence = input.evidence.trim();
    if (!label || !evidence) return;
    if (await submit({ ...input, label, evidence })) setInput(previous => ({ ...empty, supplierId: previous.supplierId }));
  }

  return (
    <form className="invoice-catalog-form" onSubmit={onSubmit}>
      <label className="invoice-field"><span>Pack supplier</span>
        <select value={input.supplierId} onChange={set('supplierId')} required disabled={disabled}>
          <option value="">Choose a supplier</option>
          {byName(catalog.suppliers.items).map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="invoice-field"><span>Pack product</span>
        <select value={input.productId} onChange={set('productId')} required disabled={disabled}>
          <option value="">Choose a product</option>
          {byName(catalog.products.items).map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="invoice-field"><span>Pack name</span>
        <input value={input.label} onChange={set('label')} maxLength={120} placeholder="Bag" required disabled={disabled} />
      </label>
      <label className="invoice-field"><span>Amount in one pack{unit ? ` (${unit})` : ''}</span>
        <input value={input.baseUnitsPerPack} onChange={set('baseUnitsPerPack')} inputMode="decimal" required disabled={disabled}
          pattern="(?=.*[1-9])(0|[1-9][0-9]{0,13})(\.[0-9]{1,6})?" title="A number above zero, such as 10 or 0.5" />
      </label>
      <label className="invoice-field"><span>Where the size is stated</span>
        <input value={input.evidence} onChange={set('evidence')} maxLength={500} placeholder="Supplier invoice or label" required disabled={disabled} />
      </label>
      <button type="submit" className="invoice-button" disabled={disabled}>Add pack size</button>
    </form>
  );
}

function WorkspaceForm({ disabled, submit }: { disabled: boolean; submit: (name: string, currency: Currency) => Promise<boolean> }) {
  const [name, setName] = useState('');
  const [currency, setCurrency] = useState<Currency | ''>('');
  return (
    <form className="invoice-catalog-form" onSubmit={event => {
      event.preventDefault();
      if (name.trim() && currency) void submit(name.trim(), currency);
    }}>
      <label className="invoice-field"><span>Workspace name</span>
        <input value={name} onChange={event => setName(event.target.value)} required maxLength={120} disabled={disabled} />
      </label>
      <label className="invoice-field"><span>Default currency</span>
        <select value={currency} onChange={event => setCurrency(event.target.value as Currency | '')} required disabled={disabled}>
          <option value="">Choose a currency</option><option>USD</option><option>LKR</option>
        </select>
      </label>
      <button type="submit" className="invoice-button invoice-primary" disabled={disabled}>Create workspace</button>
    </form>
  );
}

export function InvoiceWorkspace({ initialDocumentId, initialTenantId }: { initialDocumentId?: string | undefined; initialTenantId?: string | undefined }) {
  const token = useRef('');
  const loginToken = useRef<HTMLInputElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const renewToken = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const reasonInput = useRef<HTMLTextAreaElement>(null);
  const running = useRef(false);
  const createKey = useRef<{ tenantId: string; key: string } | null>(null);
  const importKey = useRef<{ request: string; key: string } | null>(null);
  const uploadKey = useRef<{ request: string; key: string } | null>(null);
  const reviewKey = useRef<{ request: string; key: string } | null>(null);
  const [connected, setConnected] = useState(false);
  const [expired, setExpired] = useState(false);
  const [showRejected, setShowRejected] = useState(false);
  const [workspaces, setWorkspaces] = useState<Page<Workspace>>(emptyPage);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [catalog, setCatalog] = useState<Catalog>({ suppliers: emptyPage, products: emptyPage });
  const [documents, setDocuments] = useState<Page<Summary>>(emptyPage);
  const [packs, setPacks] = useState<Pack[]>([]);
  const packSupplier = useRef<string | null>(null);
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [stale, setStale] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [editEpoch, setEditEpoch] = useState(0);
  const [approvals, setApprovals] = useState(0);
  const priceCard = useRef<HTMLDetailsElement>(null);
  const alertCard = useRef<HTMLDetailsElement>(null);
  const invoicePanel = useRef<HTMLDivElement>(null);
  const overviewRequest = useRef(0);
  const overviewFilter = useRef('');
  const [overview, setOverview] = useState<{ data: Dashboard | null; stale: boolean }>({ data: null, stale: false });
  const [alerts, setAlerts] = useState<{ status: AlertStatus; page: Page<Alert> }>({ status: 'open', page: emptyPage });
  const [action, setAction] = useState<ReviewAction | null>(null);
  const [distinctFrom, setDistinctFrom] = useState<Duplicate | null>(null);
  const [reason, setReason] = useState('');
  const [reviewError, setReviewError] = useState('');
  const canReview = workspace !== null && workspace.role !== 'viewer';

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // On a phone, both appear above the part of the form in view.
  useEffect(() => {
    if (expired) renewToken.current?.focus();
    else if (error) alert.current?.scrollIntoView({ block: 'center' });
  }, [expired, error]);

  const workspaceId = workspace?.id;
  const loadPacks = useCallback(async (supplierId: string | null) => {
    packSupplier.current = supplierId;
    setPacks([]);
    if (!workspaceId || !supplierId) return;
    try {
      const loaded: Pack[] = [];
      let cursor: string | null = null;
      do {
        const page: Page<Pack> = await api(token.current,
          tenantPath(workspaceId) + '/unit-mappings?supplierId=' + encodeURIComponent(supplierId) + (cursor ? '&after=' + cursor : ''));
        loaded.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      if (packSupplier.current === supplierId) setPacks(loaded);
    } catch (caught) {
      if (packSupplier.current !== supplierId) return;
      if (token.current && caught instanceof ApiFailure && caught.status === 401) setExpired(true);
      setError(message(caught));
    }
  }, [workspaceId]);

  // While an uploaded file is being scanned or read, ask about it again now and then, so its state appears without
  // a reload. Never while another action runs or the tab is hidden, and never over unsaved typing: then only the
  // file's state changes, and a newer revision is offered as a reload.
  const latest = useRef({ invoice, dirty });
  useEffect(() => { latest.current = { invoice, dirty }; });
  const openId = invoice?.documentId;
  const fileWaiting = waitingForFile(invoice?.source);
  useEffect(() => {
    if (!workspaceId || !openId || !fileWaiting || expired) return;
    let stopped = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const path = documentPath(workspaceId, openId) + '/draft';
    const later = () => { if (!stopped) timer = setTimeout(() => void check(), checkDelay(attempt++)); };
    async function check() {
      if (document.hidden || running.current) return later();
      let fresh: Invoice;
      try {
        fresh = await api<Invoice>(token.current, path);
      } catch (caught) {
        if (caught instanceof ApiFailure && caught.status === 401) setExpired(true);
        return later();
      }
      const { invoice: shown, dirty: typing } = latest.current;
      if (stopped || !shown || shown.documentId !== fresh.documentId) return;
      const changed = fresh.revision !== shown.revision || JSON.stringify(fresh.source) !== JSON.stringify(shown.source);
      if (changed && !typing && !running.current) saveRecord(fresh);
      else if (changed) {
        setInvoice(previous => previous && fresh.source && previous.documentId === fresh.documentId
          ? { ...previous, source: fresh.source } : previous);
        if (fresh.revision !== shown.revision) setStale(true);
      }
      if (waitingForFile(fresh.source)) later();
    }
    later();
    return () => { stopped = true; clearTimeout(timer); };
  }, [workspaceId, openId, fileWaiting, expired]);

  async function run(work: () => Promise<void>, handleError?: (error: unknown) => void) {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      return true;
    } catch (caught) {
      if (token.current && caught instanceof ApiFailure && caught.status === 401) setExpired(true);
      if (handleError) handleError(caught);
      else setError(message(caught));
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  function saveRecord(record: Invoice) {
    setInvoice(record);
    setShowRejected(false);
    setDirty(false);
    setStale(false);
    setEditEpoch(value => value + 1);
    const summary = {
      documentId: record.documentId, revision: record.revision, state: record.state,
      approvedRevision: record.approvedRevision, invoiceNumber: record.invoiceNumber, source: record.source ?? null,
    };
    setDocuments(previous => ({
      ...previous,
      items: previous.items.some(item => item.documentId === record.documentId)
        ? previous.items.map(item => item.documentId === record.documentId ? summary : item)
        : [summary, ...previous.items],
    }));
  }

  async function chooseWorkspace(selected: Workspace, documentId?: string) {
    const path = tenantPath(selected.id);
    const [suppliers, products, page, open] = await Promise.all([
      api<Page<Supplier>>(token.current, path + '/suppliers'),
      api<Page<Product>>(token.current, path + '/products'),
      selected.role === 'viewer' ? emptyPage : api<Page<Summary>>(token.current, path + '/documents'),
      api<Page<Alert>>(token.current, path + '/alerts?status=open'),
    ]);
    setWorkspace(selected);
    overviewFilter.current = '';
    setOverview({ data: null, stale: false });
    void refreshOverview(selected.id);
    setAlerts({ status: 'open', page: open });
    setCatalog({ suppliers, products });
    setDocuments(page);
    setInvoice(null);
    setDirty(false);
    setStale(false);
    if (documentId && selected.role !== 'viewer') saveRecord(await api<Invoice>(token.current, documentPath(selected.id, documentId) + '/draft'));
  }

  // The figures load beside the rest of the screen, so a slow or failed summary never blocks invoice work.
  async function refreshOverview(tenantId = workspace?.id) {
    if (!tenantId) return;
    const request = ++overviewRequest.current;
    try {
      const data = await api<Dashboard>(token.current, tenantPath(tenantId) + '/dashboard' + (overviewFilter.current && '?' + overviewFilter.current));
      if (request === overviewRequest.current) setOverview({ data, stale: false });
    } catch (caught) {
      if (request !== overviewRequest.current) return;
      setOverview(previous => ({ ...previous, stale: true }));
      if (token.current && caught instanceof ApiFailure && caught.status === 401) setExpired(true);
    }
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    const credential = loginToken.current?.value.trim();
    if (!credential) return;
    const success = await run(async () => {
      const page = await api<Page<Workspace>>(credential, '/tenants');
      token.current = credential;
      if (loginToken.current) loginToken.current.value = '';
      setConnected(true);
      setWorkspaces(page);
      const selected = page.items.find(item => item.id === initialTenantId) ?? (initialTenantId ? null : page.items[0]);
      if (selected) await chooseWorkspace(selected, initialDocumentId);
    });
    if (!success && token.current === '' && loginToken.current) loginToken.current.value = '';
  }

  function reconnect(event: FormEvent) {
    event.preventDefault();
    const credential = renewToken.current?.value.trim();
    if (!credential) return;
    void run(async () => {
      // Check the new session against the open workspace before it replaces the old one.
      await api<unknown>(credential, workspace && canReview ? tenantPath(workspace.id) + '/documents' : '/tenants');
      token.current = credential;
      setExpired(false);
      await loadPacks(packSupplier.current);
      void refreshOverview();
      setNotice(dirty ? 'Reconnected. Your unsaved changes are still here.' : 'Reconnected.');
    });
  }

  function disconnect() {
    token.current = '';
    overviewRequest.current += 1;
    setOverview({ data: null, stale: false });
    setExpired(false);
    createKey.current = null;
    reviewKey.current = null;
    importKey.current = null;
    uploadKey.current = null;
    setConnected(false);
    setWorkspaces(emptyPage);
    setWorkspace(null);
    setCatalog({ suppliers: emptyPage, products: emptyPage });
    setDocuments(emptyPage);
    setAlerts({ status: 'open', page: emptyPage });
    setInvoice(null);
    setError('');
    setNotice('');
    setStale(false);
    setDirty(false);
  }

  function createWorkspace(name: string, currency: Currency) {
    return run(async () => {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const result = await api<{ id: string }>(token.current, '/tenants', { method: 'POST', body: { name, timezone, currency } });
      const created: Workspace = { ...result, name, role: 'owner' };
      setWorkspaces(previous => ({ ...previous, items: [created, ...previous.items] }));
      await chooseWorkspace(created);
      setNotice('Workspace created.');
    });
  }

  // An invitation code joins the signed-in person to another workspace, which then opens.
  async function joinWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = String(new FormData(form).get('code') ?? '').trim();
    if (!code) return;
    await run(async () => {
      // A code is always 43 letters, digits, - or _. Anything else cannot work, so it is not sent.
      if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new ApiFailure(404, 'invitation_unavailable');
      const joined = await api<{ membershipId: string }>(token.current, '/invitations/accept', { method: 'POST', body: { token: code } });
      form.reset();
      let page = await api<Page<Workspace>>(token.current, '/tenants');
      const items = [...page.items];
      while (!items.some(item => item.membershipId === joined.membershipId) && page.nextCursor) {
        page = await api<Page<Workspace>>(token.current, nextPage('/tenants', page.nextCursor));
        items.push(...page.items);
      }
      setWorkspaces({ items, nextCursor: page.nextCursor });
      const found = items.find(item => item.membershipId === joined.membershipId);
      if (found) await chooseWorkspace(found);
      setNotice(found ? `You joined ${found.name}.` : 'You joined the workspace.');
    });
  }

  // After a deletion request the workspace is locked for everyone, so the page moves to another one, if any.
  async function afterDeletion() {
    const page = await api<Page<Workspace>>(token.current, '/tenants');
    setWorkspaces(page);
    setWorkspace(null);
    setInvoice(null);
    setDocuments(emptyPage);
    setDirty(false);
    setStale(false);
    const next = page.items[0];
    if (next) await chooseWorkspace(next);
  }

  function createCatalog(name: string, baseUnit?: BaseUnit) {
    if (!workspace) return Promise.resolve(false);
    const path = tenantPath(workspace.id);
    return run(async () => {
      if (baseUnit) {
        const product = await api<Product>(token.current, path + '/products', { method: 'POST', body: { name, baseUnit } });
        setCatalog(previous => ({ ...previous, products: appendPage({ items: [product], nextCursor: null }, previous.products) }));
        setNotice('Product added.');
      } else {
        const supplier = await api<Supplier>(token.current, path + '/suppliers', { method: 'POST', body: { name } });
        setCatalog(previous => ({ ...previous, suppliers: appendPage({ items: [supplier], nextCursor: null }, previous.suppliers) }));
        setNotice('Supplier added.');
      }
    });
  }

  function createPack(input: PackInput) {
    if (!workspace) return Promise.resolve(false);
    return run(async () => {
      await api<Pack>(token.current, tenantPath(workspace.id) + '/unit-mappings', { method: 'POST', body: input });
      if (packSupplier.current === input.supplierId) await loadPacks(input.supplierId);
      setNotice('Pack size added.');
    });
  }

  function createDraft() {
    if (!workspace) return;
    void run(async () => {
      if (createKey.current?.tenantId !== workspace.id) createKey.current = { tenantId: workspace.id, key: crypto.randomUUID() };
      const created = await api<{ documentId: string }>(token.current, tenantPath(workspace.id) + '/documents', {
        method: 'POST', body: { mode: 'manual' }, key: createKey.current.key,
      });
      const record = await api<Invoice>(token.current, documentPath(workspace.id, created.documentId) + '/draft');
      createKey.current = null;
      saveRecord(record);
      void refreshOverview();
      setNotice('Manual draft created.');
    });
  }

  async function importCsv(file: File, repeat: boolean): Promise<ImportOutcome> {
    if (!workspace) return 'failed';
    let outcome: ImportOutcome = 'failed';
    const path = tenantPath(workspace.id) + '/documents';
    const request = JSON.stringify([path, repeat, file.name, file.size, file.lastModified]);
    await run(async () => {
      if (importKey.current?.request !== request) importKey.current = { request, key: crypto.randomUUID() };
      const result = await api<{ documents: unknown[] }>(token.current, path + (repeat ? '?repeat=true' : ''), {
        method: 'POST', file, key: importKey.current.key,
      });
      importKey.current = null;
      outcome = 'done';
      void refreshOverview();
      setDocuments(await api<Page<Summary>>(token.current, path));
      const count = result.documents.length;
      setNotice(count === 1 ? '1 draft imported. Review it before approval.' : count + ' drafts imported. Review each one before approval.');
    }, caught => {
      if (caught instanceof ApiFailure && caught.code === 'duplicate_file') outcome = 'repeat';
      else if (caught instanceof ApiFailure && caught.errors.length) outcome = caught.errors;
      else setError(message(caught));
    });
    return outcome;
  }

  async function uploadSource(file: File, type: SourceType) {
    if (!workspace) return false;
    const path = tenantPath(workspace.id) + '/documents';
    // The same file retried after a failure keeps its key, so the API returns the first upload instead of a second one.
    const request = JSON.stringify([path, type, file.name, file.size, file.lastModified]);
    return run(async () => {
      if (uploadKey.current?.request !== request) uploadKey.current = { request, key: crypto.randomUUID() };
      const received = await api<{ documentId: string }>(token.current, path, {
        method: 'POST', file, fileType: type, key: uploadKey.current.key,
      });
      uploadKey.current = null;
      void refreshOverview();
      setDocuments(await api<Page<Summary>>(token.current, path));
      saveRecord(await api<Invoice>(token.current, documentPath(workspace.id, received.documentId) + '/draft'));
      setNotice('File received and kept privately. It waits for a virus scan before it can be read. You can type the invoice in now.');
    });
  }

  async function refreshAlerts(status: AlertStatus, cursor: string | null = null) {
    if (!workspace) return;
    const page = await api<Page<Alert>>(token.current,
      tenantPath(workspace.id) + '/alerts?status=' + status + (cursor ? '&after=' + encodeURIComponent(cursor) : ''));
    setAlerts(previous => ({ status, page: cursor ? { ...page, items: [...previous.page.items, ...page.items] } : page }));
  }

  async function decideAlert({ alert, status, reason }: AlertDecision) {
    if (!workspace) return false;
    let changed = '';
    const saved = await run(async () => {
      await api<Alert>(token.current, tenantPath(workspace.id) + '/alerts/' + encodeURIComponent(alert.lineId), {
        method: 'PATCH', body: { baselineLineId: alert.comparison.baseline.lineId, expectedVersion: alert.version, status, reason },
      });
      void refreshOverview();
      await refreshAlerts(alerts.status);
      setNotice(status === 'acknowledged' ? 'Alert acknowledged.' : 'Alert dismissed.');
    }, caught => {
      if (caught instanceof ApiFailure && caught.code === 'alert_changed') changed = message(caught);
      else setError(message(caught));
    });
    if (changed && await run(() => refreshAlerts(alerts.status))) setError(changed);
    return saved || changed !== '';
  }

  function openSource(invoiceId: string) {
    if (dirty) {
      setError('Save or discard your changes before opening another invoice.');
      return;
    }
    for (const card of [priceCard, alertCard]) if (card.current) card.current.open = false;
    // On a phone, the invoice opens below the part of the page in view.
    void openRecord(invoiceId).then(opened => {
      if (opened) invoicePanel.current?.scrollIntoView({ block: 'start' });
    });
  }

  async function loadPrices(filter: string, cursor: string | null) {
    if (!workspace) return null;
    let page: Page<Price> | null = null;
    const query = [filter, cursor && 'after=' + encodeURIComponent(cursor)].filter(Boolean).join('&');
    await run(async () => {
      page = await api<Page<Price>>(token.current, tenantPath(workspace.id) + '/price-observations' + (query && '?' + query));
    });
    return page as Page<Price> | null;
  }

  async function openRecord(documentId: string) {
    if (!workspace) return false;
    return run(async () => {
      saveRecord(await api<Invoice>(token.current, documentPath(workspace.id, documentId) + '/draft'));
    });
  }

  function updateDraft(draft: Draft) {
    if (!workspace || !invoice) return;
    void run(async () => {
      saveRecord(await api<Invoice>(token.current, documentPath(workspace.id, invoice.documentId) + '/draft', {
        method: 'PUT', body: { expectedRevision: invoice.revision, draft },
      }));
      setNotice('Draft saved.');
    }, caught => {
      if (caught instanceof ApiFailure && caught.code === 'revision_conflict') setStale(true);
      setError(message(caught));
    });
  }

  function beginReview(next: ReviewAction) {
    setAction(next);
    setReason('');
    setReviewError('');
    dialog.current?.showModal();
    reasonInput.current?.focus();
  }

  function closeReview() {
    dialog.current?.close();
    setAction(null);
    setReviewError('');
  }

  async function confirmReview(event: FormEvent) {
    event.preventDefault();
    if (!workspace || !invoice || !action || !reason.trim()) return;
    const isAmend = action === 'amend';
    const path = isAmend
      ? tenantPath(workspace.id) + '/invoices/' + encodeURIComponent(invoice.documentId) + '/amend'
      : documentPath(workspace.id, invoice.documentId) + '/' + action;
    const body = isAmend
      ? { expectedApprovedRevision: invoice.approvedRevision, reason: reason.trim() }
      : { expectedRevision: invoice.revision, reason: reason.trim(),
        ...(action === 'distinct' && distinctFrom ? { duplicateId: distinctFrom.documentId, duplicateRevision: distinctFrom.revision } : {}) };
    let duplicate = '';
    const request = path + JSON.stringify(body);
    setReviewError('');
    const success = await run(async () => {
      if (reviewKey.current?.request !== request) reviewKey.current = { request, key: crypto.randomUUID() };
      const saved = await api<Invoice>(token.current, path, { method: 'POST', body, key: reviewKey.current.key });
      reviewKey.current = null;
      saveRecord(saved);
      void refreshOverview();
      if (action === 'approve') {
        setApprovals(value => value + 1);
        // The approval is saved. A failed refresh must not look like a failed approval.
        await refreshAlerts('open').catch(() => undefined);
      }
      setNotice(action === 'approve' ? 'Invoice approved.' : action === 'reject' ? 'Draft rejected.' : action === 'distinct' ? 'Marked as different.' : 'Amendment draft created.');
    }, caught => {
      if (caught instanceof ApiFailure && caught.code === 'revision_conflict') {
        setStale(true);
        closeReview();
        setError(message(caught));
      } else if (caught instanceof ApiFailure && caught.code === 'duplicate_invoice') {
        duplicate = message(caught);
      } else if (caught instanceof ApiFailure && caught.status === 401) {
        closeReview();
        setError(message(caught));
      } else {
        setReviewError(message(caught));
      }
    });
    if (success || duplicate) closeReview();
    // Another invoice was approved meanwhile. Show it next to this draft.
    if (duplicate && await run(async () => saveRecord(await api<Invoice>(token.current, documentPath(workspace.id, invoice.documentId) + '/draft')))) {
      setError(duplicate);
    }
  }

  const editable = canReview && invoice?.state === 'needs_review';
  const duplicates = editable ? invoice.duplicates ?? [] : [];
  const prepareApproval = editable && duplicates.every(duplicate => duplicate.distinctReason !== null) && invoice.draft?.total != null && invoice.validation.reason === null && !dirty && !stale;
  const inhibited = busy || dirty;
  const amendmentRejected = invoice?.state === 'rejected' && invoice.approvedRevision !== null && invoice.approvedDraft !== null;
  const shown: Invoice | null = invoice && amendmentRejected && !showRejected
    ? { ...invoice, revision: invoice.approvedRevision!, state: 'approved', draft: invoice.approvedDraft, validation: { reason: null, difference: null } }
    : invoice;

  return (
    <div className="invoice-interface">
      {activityStatus(busy, notice)}
      {error && <p ref={alert} role="alert" className="invoice-alert">{error}</p>}
      {!connected ? (
        <form className="invoice-card invoice-connect" onSubmit={connect}>
          <h2>Connect to your local workspace</h2>
          <p className="invoice-muted">Use the short-lived synthetic session generated by <code>pnpm db:local:init</code>.</p>
          <label className="invoice-field"><span>Synthetic session token</span>
            <input ref={loginToken} type="password" autoComplete="off" spellCheck={false} required maxLength={8192} disabled={busy} />
          </label>
          <button type="submit" className="invoice-button invoice-primary" disabled={busy}>Connect</button>
        </form>
      ) : (
        <>
          {expired && <form className="invoice-card invoice-connect" aria-labelledby="expired-heading" onSubmit={reconnect}>
            <h2 id="expired-heading">Session expired</h2>
            <p className="invoice-muted">{dirty ? 'Your unsaved changes are still on this page. ' : ''}Enter a fresh session to continue.</p>
            <label className="invoice-field"><span>Synthetic session token</span>
              <input ref={renewToken} type="password" autoComplete="off" spellCheck={false} required maxLength={8192} disabled={busy} />
            </label>
            <button type="submit" className="invoice-button invoice-primary" disabled={busy}>Reconnect</button>
          </form>}
          <section className="invoice-card invoice-workspace" aria-label="Workspace session">
            {workspaces.items.length ? (
              <label className="invoice-field"><span>Workspace</span>
                <select value={workspace?.id ?? ''} onChange={event => {
                  const selected = workspaces.items.find(item => item.id === event.target.value);
                  if (selected) void run(() => chooseWorkspace(selected, initialDocumentId && !invoice ? initialDocumentId : undefined));
                }} disabled={inhibited}>
                  <option value="" disabled>Choose a workspace</option>
                  {workspaces.items.map(item => <option value={item.id} key={item.id}>{item.name} ({item.role})</option>)}
                </select>
              </label>
            ) : <p>No workspaces are available for this session.</p>}
            {workspaces.nextCursor && <button type="button" className="invoice-button" disabled={busy}
              onClick={() => void run(async () => {
                const page = await api<Page<Workspace>>(token.current, nextPage('/tenants', workspaces.nextCursor));
                setWorkspaces(previous => appendPage(previous, page));
              })}>More workspaces</button>}
            <button type="button" className="invoice-button" onClick={disconnect} disabled={inhibited}>Disconnect</button>
            {!workspaces.items.length && <WorkspaceForm disabled={busy} submit={createWorkspace} />}
            <form className="invoice-join" aria-label="Join a workspace" onSubmit={event => void joinWorkspace(event)}>
              <label className="invoice-field"><span>Invitation code</span>
                <input name="code" autoComplete="off" spellCheck={false} disabled={busy} /></label>
              <button type="submit" className="invoice-button" disabled={inhibited}>Join workspace</button>
            </form>
          </section>
          {workspace && <details className="invoice-card invoice-catalog invoice-prices-card" open={!initialDocumentId}>
            <summary>Overview</summary>
            <Overview key={workspace.id} data={overview.data} stale={overview.stale} suppliers={catalog.suppliers.items} disabled={busy}
              onFilter={filter => { overviewFilter.current = filter; void refreshOverview(); }}
              onAlerts={() => {
                if (!alertCard.current) return;
                alertCard.current.open = true;
                alertCard.current.scrollIntoView({ block: 'start' });
              }} onOpen={canReview ? openSource : null} />
          </details>}
          {workspace && <details ref={alertCard} className="invoice-card invoice-catalog invoice-prices-card">
            <summary>Price alerts{alerts.status === 'open' && alerts.page.items.length > 0
              && ` (${alerts.page.items.length}${alerts.page.nextCursor ? '+' : ''})`}</summary>
            <PriceAlerts key={workspace.id} alerts={alerts.page} status={alerts.status} disabled={busy}
              onStatus={status => void run(() => refreshAlerts(status))}
              onMore={() => void run(() => refreshAlerts(alerts.status, alerts.page.nextCursor))}
              onOpen={canReview ? openSource : null} onDecide={canReview ? decideAlert : null} />
          </details>}
          {workspace && <details ref={priceCard} className="invoice-card invoice-catalog invoice-prices-card">
            <summary>Price history</summary>
            <PriceHistory key={workspace.id + '/' + approvals} suppliers={catalog.suppliers.items} products={catalog.products.items}
              disabled={busy} load={loadPrices} onOpen={canReview ? openSource : null} />
          </details>}
          {workspace && (workspace.role === 'owner' || workspace.role === 'admin') && <TeamSettings key={workspace.id} workspace={workspace}
            call={(path, options) => api(token.current, path, options)} callCsv={path => apiCsv(token.current, path)} run={run} busy={busy} notify={setNotice} onDeleted={afterDeletion} />}
          {workspace?.role === 'viewer' && <section className="invoice-card">
            <h2>Invoice review access</h2>
            <p className="invoice-muted">Reviewing manual drafts requires reviewer access in this workspace.</p>
          </section>}
          {canReview && workspace && (
            <div className="invoice-layout">
              <aside className="invoice-panel" aria-label="Invoice workspace tools">
                <section className="invoice-card invoice-queue" aria-labelledby="queue-heading">
                  <div className="invoice-section-head">
                    <h2 id="queue-heading">Invoices</h2>
                    {canReview && <button className="invoice-button invoice-primary" type="button" onClick={createDraft} disabled={inhibited}>New draft</button>}
                  </div>
                  {documents.items.length === 0 && <p className="invoice-muted">No invoices in this workspace.</p>}
                  <ul>
                    {documents.items.map(item => (
                      <li key={item.documentId}>
                        <button type="button" className="invoice-queue-item" disabled={inhibited}
                          aria-current={invoice?.documentId === item.documentId || undefined} onClick={() => void openRecord(item.documentId)}>
                          <span>{item.invoiceNumber ?? (item.source ? 'Uploaded file' : 'Manual draft')}</span>
                          <small>{statusLabel(item)} · Revision {item.state === 'rejected' && item.approvedRevision !== null ? item.approvedRevision : item.revision}</small>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {documents.nextCursor && <button type="button" className="invoice-button" disabled={busy}
                    onClick={() => void run(async () => {
                      const path = nextPage(tenantPath(workspace.id) + '/documents', documents.nextCursor);
                      const page = await api<Page<Summary>>(token.current, path);
                      setDocuments(previous => appendPage(previous, page));
                    })}>More invoices</button>}
                </section>
                <CsvImport key={'import-' + workspace.id} disabled={busy} submit={importCsv} />
                {canReview && <SourceUpload key={'upload-' + workspace.id} disabled={busy} submit={uploadSource} />}
                {(canReview || catalog.suppliers.nextCursor || catalog.products.nextCursor) && (
                  <details className="invoice-card invoice-catalog" key={workspace.id}>
                    <summary>Suppliers and products</summary>
                    {canReview && <>
                      <CatalogForm disabled={busy} submit={createCatalog} />
                      <CatalogForm product disabled={busy} submit={createCatalog} />
                      <PackForm catalog={catalog} disabled={busy} submit={createPack} />
                    </>}
                    {(['suppliers', 'products'] as const).map(kind => catalog[kind].nextCursor && (
                      <button className="invoice-button" key={kind} type="button" disabled={busy} onClick={() => void run(async () => {
                        const path = nextPage(tenantPath(workspace.id) + '/' + kind, catalog[kind].nextCursor);
                        if (kind === 'suppliers') {
                          const page = await api<Page<Supplier>>(token.current, path);
                          setCatalog(previous => ({ ...previous, suppliers: appendPage(previous.suppliers, page) }));
                        } else {
                          const page = await api<Page<Product>>(token.current, path);
                          setCatalog(previous => ({ ...previous, products: appendPage(previous.products, page) }));
                        }
                      })}>Load more {kind}</button>
                    ))}
                  </details>
                )}
              </aside>
              <div className="invoice-panel" ref={invoicePanel}>
                {!invoice ? <section className="invoice-card invoice-empty">
                  <h2>{canReview ? 'Open a draft to begin' : 'Open an invoice to review'}</h2>
                  <p className="invoice-muted">{canReview
                    ? 'Select an invoice or create a new draft. You can add suppliers and products from the workspace panel.'
                    : 'Choose an invoice from the list to view its saved details.'}</p>
                </section> : (
                  <>
                    {stale && <div className="invoice-card invoice-conflict">
                      <p>Reloading replaces unsaved changes with the latest saved revision.</p>
                      <button type="button" className="invoice-button" disabled={busy} onClick={() => void openRecord(invoice.documentId)}>Reload latest revision</button>
                    </div>}
                    {amendmentRejected && <div className="invoice-card invoice-conflict">
                      <p>Amendment revision {invoice.revision} was rejected. The approved invoice, revision {invoice.approvedRevision}, is still in effect.</p>
                      <button type="button" className="invoice-button" disabled={busy} onClick={() => setShowRejected(value => !value)}>
                        {showRejected ? 'Show approved invoice' : 'Show rejected amendment'}</button>
                    </div>}
                    {invoice.source && <section className="invoice-card invoice-source" aria-label="Source file">
                      <p aria-live="polite"><strong>Source file:</strong> {sourceLabel(invoice.source)}. {jobLabel(invoice.source)}</p>
                      <p className="invoice-muted">Fingerprint (SHA-256) <code>{invoice.source.sha256.slice(0, 12)}…</code></p>
                      {!!invoice.evidence?.length && <>
                        <h3 id="evidence-heading">Values read from this file</h3>
                        <dl aria-labelledby="evidence-heading">
                          {invoice.evidence.map(item => <div key={item.field}><dt>{evidenceLabel(item)}</dt><dd>{item.text}</dd></div>)}
                        </dl>
                      </>}
                    </section>}
                    {duplicates.length > 0 && <DuplicateNotice invoice={invoice} duplicates={duplicates} disabled={inhibited || stale}
                      onOpen={openRecord} onDistinct={duplicate => { setDistinctFrom(duplicate); beginReview('distinct'); }} />}
                    <DraftEditor invoice={shown!} key={`${invoice.documentId}:${editEpoch}:${showRejected}`} suppliers={catalog.suppliers.items}
                      products={catalog.products.items} packs={packs} onSupplier={loadPacks} editable={editable} busy={busy || stale} dirty={dirty}
                      onDirty={() => setDirty(true)} onSave={updateDraft}
                      onDiscard={() => { setDirty(false); setEditEpoch(value => value + 1); }} />
                    {canReview && <section className="invoice-card" aria-label="Review decision">
                      <div className="invoice-actions">
                        {editable && <>
                          <button className="invoice-button invoice-primary" type="button" disabled={busy || !prepareApproval}
                            onClick={() => beginReview('approve')}>Approve invoice</button>
                          <button className="invoice-button" type="button" disabled={inhibited || stale}
                            onClick={() => beginReview('reject')}>Reject draft</button>
                        </>}
                        {!editable && invoice.approvedRevision != null &&
                          <button className="invoice-button" type="button" disabled={busy || stale}
                            onClick={() => beginReview('amend')}>Start amendment</button>}
                      </div>
                    </section>}
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}
      <dialog ref={dialog} className="invoice-dialog" aria-labelledby="confirm-heading" onCancel={event => {
        if (busy) event.preventDefault();
        else closeReview();
      }}>
        <form onSubmit={confirmReview}>
          <h2 id="confirm-heading">{action ? actionLabels[action] : 'Review decision'}</h2>
          {invoice && (action === 'amend'
            ? <p>The active approval, revision {invoice.approvedRevision}, stays in effect until the new draft is approved.</p>
            : <p>Revision {invoice.revision}{invoice.draft?.total && invoice.draft.currency ? ` · ${invoice.draft.currency} ${invoice.draft.total}` : ''}</p>)}
          {reviewError && <p role="alert" className="invoice-alert">{reviewError}</p>}
          <label className="invoice-field"><span>Reason</span>
            <textarea ref={reasonInput} required maxLength={500} rows={3} disabled={busy} value={reason}
              onChange={event => setReason(event.target.value)} />
          </label>
          <div className="invoice-actions">
            <button type="submit" className="invoice-button invoice-primary" disabled={busy || !reason.trim()}>Confirm {action === 'amend' ? 'amendment' : action === 'reject' ? 'rejection' : action === 'distinct' ? 'difference' : 'approval'}</button>
            <button type="button" className="invoice-button" disabled={busy} onClick={closeReview}>Cancel</button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

function activityStatus(busy: boolean, notice: ReactNode) {
  return <p role="status" className={busy || notice ? 'invoice-notice' : 'sr-only'}>{busy ? 'Working…' : notice}</p>;
}
