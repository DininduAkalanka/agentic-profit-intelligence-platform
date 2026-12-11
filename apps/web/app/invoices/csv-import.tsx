'use client';

import { useRef, useState, type FormEvent } from 'react';
import type { ImportError } from './api';
import { importErrors, importTemplate } from './csv-format';

const maxBytes = 2 * 1024 * 1024;

export type ImportOutcome = 'done' | 'failed' | 'repeat' | ImportError[];

export function CsvImport({ disabled, submit }: { disabled: boolean; submit: (file: File, repeat: boolean) => Promise<ImportOutcome> }) {
  const input = useRef<HTMLInputElement>(null);
  const [errors, setErrors] = useState<ImportError[]>([]);
  const [problem, setProblem] = useState('');
  const [repeat, setRepeat] = useState(false);

  function reset() {
    setErrors([]);
    setProblem('');
    setRepeat(false);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const file = input.current?.files?.[0];
    if (!file) return;
    if (file.size > maxBytes) {
      setProblem('The file is larger than 2 MiB. Split it.');
      return;
    }
    const again = repeat;
    reset();
    const outcome = await submit(file, again);
    if (outcome === 'done' && input.current) input.current.value = '';
    if (outcome === 'repeat') {
      setRepeat(true);
      setProblem('This file was imported before. Importing it again creates the same drafts a second time.');
    }
    if (Array.isArray(outcome)) {
      setErrors(outcome);
      setProblem('Nothing was imported. Correct these rows and choose the file again.');
    }
  }

  return (
    <details className="invoice-card invoice-catalog">
      <summary>Import from CSV</summary>
      <p className="invoice-muted">Each invoice becomes a draft for review. Up to 2,000 rows and 2 MiB. The file itself is not kept.</p>
      <p><a href={'data:text/csv;charset=utf-8,' + encodeURIComponent(importTemplate)} download="invoice-import-v1.csv">Download the template</a></p>
      <form className="invoice-catalog-form" onSubmit={onSubmit}>
        <label className="invoice-field"><span>CSV file</span>
          <input ref={input} type="file" accept=".csv,text/csv" required disabled={disabled} onChange={reset} />
        </label>
        <button type="submit" className="invoice-button" disabled={disabled}>{repeat ? 'Import again' : 'Import drafts'}</button>
      </form>
      {problem && <p role="alert" className="invoice-alert">{problem}</p>}
      {errors.length > 0 && <ul className="invoice-import-errors">
        {errors.map((error, index) => <li key={index}>
          <strong>Row {error.row}{error.column && ', ' + error.column}</strong> {importErrors[error.code] ?? 'Check this value.'}
        </li>)}
        {errors.length === 100 && <li>Only the first 100 errors are shown.</li>}
      </ul>}
    </details>
  );
}
