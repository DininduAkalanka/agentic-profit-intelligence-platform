import { expect, it } from 'vitest';
import { importColumns, importError } from '../../packages/contracts/src/manual-review.ts';
import { ImportRejected, parseRecords, readInvoices } from '../../services/api/src/invoices/csv.js';
import { importErrors, importTemplate } from '../../apps/web/app/invoices/csv-format';

const header = importColumns.join(',');
const good = { invoice_ref: 'A', supplier: 'Demo', invoice_number: '007', invoice_date: '2026-11-01', currency: 'USD', freight_basis: 'excluded',
  invoice_discount: '0', fees: '0', total: '20.00', product: 'Rice', quantity: '10', unit: 'kg', pack_name: '', subtotal: '20.00', line_discount: '0',
  discount_eligible: 'yes', tax: '0', tax_treatment: 'recoverable' };
const row = (change: Partial<typeof good> = {}) => importColumns.map(column => ({ ...good, ...change })[column]).join(',');
const read = (...rows: string[]) => readInvoices(Buffer.from([header, ...rows].join('\r\n')));
function errors(run: () => unknown) {
  try { run(); } catch (error) {
    if (error instanceof ImportRejected) return error.errors;
    throw error;
  }
  throw new Error('Expected the import to be rejected');
}

it('parses quoted commas, quotes and line breaks and rejects broken structure', () => {
  expect(parseRecords('a,"b,""c""\r\nd",\r\n"",e')).toEqual([['a', 'b,"c"\r\nd', ''], ['', 'e']]);
  expect(parseRecords('a\nb\n')).toEqual([['a'], ['b']]);
  for (const bad of ['"a', 'a"b"', '"a"b', 'a\rb']) expect(errors(() => parseRecords(bad))).toEqual([{ row: 1, column: null, code: 'invalid_structure' }]);
});

it('groups rows into invoices, keeps exact text and leaves blanks unknown', () => {
  const invoices = read(row(), row({ invoice_ref: 'B', invoice_number: '', invoice_date: '', total: '', discount_eligible: '', tax_treatment: '' }),
    row({ product: '=1+1', unit: 'pack', pack_name: 'Bag', quantity: '2.5', discount_eligible: 'NO' }), ',,,,,,,,,,,,,,,,,');
  expect(invoices).toHaveLength(2);
  expect(invoices[0]).toMatchObject({ reference: 'A', invoiceNumber: '007', total: '20.00', date: '2026-11-01', supplier: 'Demo' });
  expect(invoices[0]!.lines).toMatchObject([{ row: 2, product: 'Rice', quantity: '10', unit: 'kg', pack: null, discountEligible: true },
    { row: 4, product: '=1+1', quantity: '2.5', unit: 'pack', pack: 'Bag', discountEligible: false }]);
  expect(invoices[1]).toMatchObject({ invoiceNumber: null, date: null, total: null, lines: [{ discountEligible: null, taxTreatment: null }] });
});

it('accepts a byte order mark and columns in another order', () => {
  const names = [...importColumns].reverse();
  const text = '﻿' + names.join(',').toUpperCase() + '\n' + names.map(name => good[name]).join(',') + '\n';
  expect(readInvoices(Buffer.from(text))).toMatchObject([{ reference: 'A', total: '20.00' }]);
});

it.each([
  ['invoice_ref', '', 'required'], ['invoice_ref', 'a\u0007', 'invalid_text'], ['invoice_number', 'x'.repeat(81), 'invalid_text'],
  ['invoice_date', '11/01/2026', 'invalid_date'], ['invoice_date', '2026-02-30', 'invalid_date'], ['currency', 'usd', 'invalid_choice'],
  ['total', '$20', 'invalid_amount'], ['total', '-1', 'invalid_amount'], ['subtotal', '1.005', 'invalid_amount'], ['tax', '1e3', 'invalid_amount'],
  ['quantity', '007', 'invalid_quantity'], ['unit', 'lb', 'invalid_choice'], ['unit', 'pack', 'required'], ['pack_name', 'Bag', 'invalid_choice'],
  ['discount_eligible', 'maybe', 'invalid_choice'], ['discount_eligible', 'constructor', 'invalid_choice'], ['tax_treatment', 'none', 'invalid_choice'],
] as const)('reports %s %j by row without changing it', (column, value, code) => {
  const found = errors(() => read(row(), row({ invoice_ref: 'B', [column]: value })));
  expect(found).toEqual([{ row: 3, column: column === 'unit' && code === 'required' ? 'pack_name' : column, code }]);
  for (const error of found) expect(importError.safeParse(error).success).toBe(true);
});

it('reports rows that disagree about the same invoice and caps the list of errors', () => {
  expect(errors(() => read(row(), row({ total: '21.00', currency: 'LKR' })))).toEqual([
    { row: 3, column: 'currency', code: 'conflicting_value' }, { row: 3, column: 'total', code: 'conflicting_value' }]);
  expect(errors(() => read(...Array.from({ length: 300 }, () => row({ quantity: 'x' }))))).toHaveLength(100);
});

it('enforces the file limits', () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => row({ invoice_ref: 'R' + Math.floor(i / 100) }));
  expect(read(...many(2000)).flatMap(invoice => invoice.lines)).toHaveLength(2000);
  expect(errors(() => read(...many(2001)))).toEqual([{ row: 2002, column: null, code: 'too_many_rows' }]);
  expect(errors(() => read(...Array.from({ length: 101 }, () => row())))).toEqual([{ row: 102, column: null, code: 'too_many_lines' }]);
  for (const text of ['', header, header + '\n,,\n']) {
    expect(errors(() => readInvoices(Buffer.from(text)))[0]!.code).toMatch(/empty_file|invalid_structure/);
  }
  expect(errors(() => readInvoices(Buffer.from(header.replaceAll(',', ';'))))[0]!.code).toBe('invalid_header');
  expect(errors(() => readInvoices(Buffer.from(header.replace('tax,', 'total,'))))[0]!.code).toBe('invalid_header');
  expect(errors(() => readInvoices(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe])))[0]!.code).toBe('invalid_encoding');
});

it('offers a template the importer reads and explains every error', () => {
  expect(readInvoices(Buffer.from(importTemplate))).toMatchObject([{ reference: '1', lines: [{ row: 2 }, { row: 3 }] }]);
  expect(Object.keys(importErrors).sort()).toEqual([...importError.shape.code.options].sort());
});
