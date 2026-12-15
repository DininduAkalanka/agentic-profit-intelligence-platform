'use client';

import { useRef, useState, type FormEvent } from 'react';
import type { SourceType } from './api';
import { maxSourceBytes, sourceTypeOf } from './source-format';

export function SourceUpload({ disabled, submit }: { disabled: boolean; submit: (file: File, type: SourceType) => Promise<boolean> }) {
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState('');

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const file = input.current?.files?.[0];
    if (!file) return;
    const type = sourceTypeOf(file);
    if (!type) return setProblem('Choose a PDF, PNG or JPEG file.');
    if (file.size > maxSourceBytes) return setProblem('The file is larger than 10 MiB.');
    setProblem('');
    if (await submit(file, type) && input.current) input.current.value = '';
  }

  return (
    <details className="invoice-card invoice-catalog">
      <summary>Upload an invoice file</summary>
      <p className="invoice-caution" role="note">Test invoices only: do not upload real invoices. Nothing reads a file until a virus scan finds it clean.</p>
      <p className="invoice-muted">A PDF, PNG or JPEG of up to 10 MiB. The file is kept privately and is not opened or read until it has been scanned. You can type the invoice in meanwhile.</p>
      <form className="invoice-catalog-form" onSubmit={onSubmit}>
        <label className="invoice-field"><span>Invoice file</span>
          <input ref={input} type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" required disabled={disabled}
            onChange={() => setProblem('')} />
        </label>
        <button type="submit" className="invoice-button" disabled={disabled}>Upload file</button>
      </form>
      {problem && <p role="alert" className="invoice-alert">{problem}</p>}
    </details>
  );
}
