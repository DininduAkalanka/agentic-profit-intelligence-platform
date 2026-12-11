'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { baseUnits, byName, emptyDraft, states, validationMessages, type Currency, type Draft, type DraftLine, type Invoice, type Pack, type Product, type Supplier } from './api';

const blankLine: DraftLine = {
  productId: null, quantity: null, unit: null, mappingId: null, subtotal: null,
  lineDiscount: null, discountEligible: null, tax: null, taxTreatment: null,
};

function field(value: string) {
  return value.trim() === '' ? null : value;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="invoice-field"><span>{label}</span>{children}</label>;
}

function Amount({ label, value, onChange, quantity }: {
  label: string; value: string | null; onChange: (value: string | null) => void; quantity?: boolean;
}) {
  return (
    <Field label={label}>
      <input inputMode="decimal" maxLength={28} pattern={quantity ? '(0|[1-9][0-9]{0,13})(\\.[0-9]{1,6})?' : '(0|[1-9][0-9]{0,13})(\\.[0-9]{1,2})?'}
        title={quantity ? 'A number such as 7 or 2.5, without extra zeros at the start' : 'An amount such as 1250.50, with at most two decimals'} value={value ?? ''} onChange={event => onChange(field(event.target.value))} />
    </Field>
  );
}

// A pack size belongs to one supplier and product, so it cannot follow a change of either.
function withoutPack<T extends DraftLine>(line: T): T {
  return { ...line, unit: line.unit === 'pack' ? null : line.unit, mappingId: null };
}

function LineFields({ value, products, packs, onChange }: { value: DraftLine; products: Product[]; packs: Pack[]; onChange: (line: DraftLine) => void }) {
  const choices = packs.filter(pack => pack.productId === value.productId);
  const baseUnit = products.find(product => product.id === value.productId)?.baseUnit;
  return (
    <div className="invoice-grid">
      <Field label="Product">
        <select value={value.productId ?? ''} onChange={event => onChange({ ...withoutPack(value), productId: field(event.target.value) })}>
          <option value="">Choose a product</option>
          {value.productId && !products.some(product => product.id === value.productId) &&
            <option value={value.productId}>Current product</option>}
          {byName(products).map(product => <option value={product.id} key={product.id}>{product.name} ({product.baseUnit})</option>)}
        </select>
      </Field>
      <Amount label="Quantity" quantity value={value.quantity} onChange={quantity => onChange({ ...value, quantity })} />
      <Field label="Unit">
        <select value={(value.unit === 'pack' ? value.mappingId : value.unit) ?? ''} onChange={event => {
          const pack = choices.find(choice => choice.id === event.target.value);
          onChange({ ...value, unit: pack ? 'pack' : (event.target.value || null) as DraftLine['unit'], mappingId: pack?.id ?? null });
        }}>
          <option value="">Choose a unit</option>
          {baseUnits.map(unit => <option key={unit}>{unit}</option>)}
          {choices.map(pack => <option value={pack.id} key={pack.id}>{pack.label} ({pack.baseUnitsPerPack}{baseUnit ? ' ' + baseUnit : ''})</option>)}
          {value.unit === 'pack' && value.mappingId && !choices.some(pack => pack.id === value.mappingId) &&
            <option value={value.mappingId} disabled>Saved pack size</option>}
        </select>
      </Field>
      <Amount label="Subtotal before discounts and tax" value={value.subtotal} onChange={subtotal => onChange({ ...value, subtotal })} />
      <Amount label="Line discount" value={value.lineDiscount} onChange={lineDiscount => onChange({ ...value, lineDiscount })} />
      <Field label="Eligible for invoice discount">
        <select value={value.discountEligible === null ? '' : String(value.discountEligible)}
          onChange={event => onChange({ ...value, discountEligible: event.target.value === '' ? null : event.target.value === 'true' })}>
          <option value="">Unknown</option><option value="true">Yes</option><option value="false">No</option>
        </select>
      </Field>
      <Amount label="Tax" value={value.tax} onChange={tax => onChange({ ...value, tax })} />
      <Field label="Tax treatment">
        <select value={value.taxTreatment ?? ''} onChange={event => onChange({ ...value, taxTreatment: (event.target.value || null) as DraftLine['taxTreatment'] })}>
          <option value="">Unknown</option>
          <option value="recoverable">Recoverable</option><option value="nonrecoverable">Nonrecoverable</option>
        </select>
      </Field>
    </div>
  );
}

export function DraftEditor({ invoice, suppliers, products, packs, editable, busy, dirty, onDirty, onDiscard, onSave, onSupplier }: {
  invoice: Invoice; suppliers: Supplier[]; products: Product[]; packs: Pack[]; editable: boolean; busy: boolean; dirty: boolean;
  onDirty: () => void; onDiscard: () => void; onSave: (draft: Draft) => void;
  onSupplier: (supplierId: string | null) => void;
}) {
  const [draft, setDraft] = useState(invoice.draft ?? emptyDraft);
  const [lines, setLines] = useState(() => draft.lines.map((line, index) => ({ key: String(index), ...line })));

  useEffect(() => { onSupplier(draft.supplierId); }, [draft.supplierId, onSupplier]);

  function change<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft(previous => ({ ...previous, [key]: value }));
    onDirty();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    onSave({ ...draft, lines: lines.map(({ key, ...line }) => { void key; return line; }) });
  }

  const validation = invoice.validation.reason;
  return (
    <form className="invoice-card invoice-editor" aria-labelledby="draft-heading" onSubmit={submit}>
      <div className="invoice-section-head">
        <div>
          <h2 id="draft-heading">{invoice.draft?.invoiceNumber ?? 'Manual invoice'}</h2>
          <p>Revision {invoice.revision}{invoice.approvedRevision !== null && ` · Active approval ${invoice.approvedRevision}`}</p>
        </div>
        <span className={`invoice-badge invoice-badge--${invoice.state}`}>{states[invoice.state]}</span>
      </div>
      <div className="invoice-review-check" aria-live="polite">
        {dirty ? 'Save your changes to check the current totals.' : validation
          ? validationMessages[validation] ?? 'Review the saved invoice fields before approval.'
          : invoice.draft ? 'The saved amounts passed reconciliation.' : 'Enter the invoice details and save to check the totals.'}
        {!dirty && invoice.validation.difference !== null && (
          <span> Reconciliation difference {invoice.draft?.currency} {invoice.validation.difference}.</span>
        )}
      </div>
      <fieldset disabled={!editable || busy}>
        <legend className="sr-only">Invoice details</legend>
        <div className="invoice-grid">
          <Field label="Supplier">
            <select value={draft.supplierId ?? ''} disabled={invoice.approvedRevision !== null} onChange={event => {
              change('supplierId', field(event.target.value));
              setLines(lines.map(withoutPack));
            }}>
              <option value="">Choose a supplier</option>
              {draft.supplierId && !suppliers.some(supplier => supplier.id === draft.supplierId) &&
                <option value={draft.supplierId}>Current supplier</option>}
              {byName(suppliers).map(supplier => <option value={supplier.id} key={supplier.id}>{supplier.name}</option>)}
            </select>
          </Field>
          <Field label="Invoice number">
            <input value={draft.invoiceNumber ?? ''} maxLength={80} onChange={event => change('invoiceNumber', field(event.target.value))} />
          </Field>
          <Field label="Invoice date">
            <input type="date" value={draft.date ?? ''} onChange={event => change('date', field(event.target.value))} />
          </Field>
          <Field label="Currency">
            <select value={draft.currency ?? ''} onChange={event => change('currency', (event.target.value || null) as Currency | null)}>
              <option value="">Choose a currency</option><option>USD</option><option>LKR</option>
            </select>
          </Field>
          <Field label="Freight in line prices">
            <select value={draft.freightBasis ?? ''} onChange={event => change('freightBasis', event.target.value === 'excluded' ? 'excluded' : null)}>
              <option value="">Unknown</option><option value="excluded">Prices exclude freight</option>
            </select>
          </Field>
          <Amount label="Invoice discount" value={draft.headerDiscount} onChange={value => change('headerDiscount', value)} />
          <Amount label="Fees" value={draft.fees} onChange={value => change('fees', value)} />
          <Amount label="Invoice total" value={draft.total} onChange={value => change('total', value)} />
        </div>
        <section className="invoice-lines" aria-labelledby="line-heading">
          <div className="invoice-section-head">
            <h3 id="line-heading">Line items</h3>
            {editable && <button className="invoice-button" type="button" disabled={lines.length >= 100}
              onClick={() => { setLines([...lines, { ...blankLine, key: crypto.randomUUID() }]); onDirty(); }}>Add line</button>}
          </div>
          {lines.length === 0 && <p className="invoice-muted">No line items yet.</p>}
          {lines.map(({ key, ...line }, index) => (
            <fieldset className="invoice-line" key={key}>
              <legend>Line {index + 1}</legend>
              <LineFields value={line} products={products} packs={packs} onChange={value => {
                setLines(lines.map(item => item.key === key ? { key, ...value } : item));
                onDirty();
              }} />
              {editable && <button className="invoice-button invoice-remove" type="button" aria-label={`Remove line ${index + 1}`}
                onClick={() => { setLines(lines.filter(item => item.key !== key)); onDirty(); }}>Remove line</button>}
            </fieldset>
          ))}
        </section>
      </fieldset>
      {editable && (
        <div className="invoice-actions">
          <button className="invoice-button invoice-primary" type="submit" disabled={busy || !dirty}>Save draft</button>
          {dirty && <button className="invoice-button" type="button" onClick={onDiscard} disabled={busy}>Discard changes</button>}
        </div>
      )}
    </form>
  );
}
