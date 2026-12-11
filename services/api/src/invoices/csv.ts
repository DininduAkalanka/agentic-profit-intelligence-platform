import { draftInput, importColumns, supplierCreate, type Draft, type ImportError } from '@profitguard/contracts/manual-review';

export const maxImportBytes = 2 * 1024 * 1024;
const maxRows = 2000;
const maxLines = 100;
const maxErrors = 100;

type Column = typeof importColumns[number];
type Cells = Record<Column, string>;
export type ImportedLine = Omit<Draft['lines'][number], 'productId' | 'mappingId'> & { row: number; product: string | null; pack: string | null };
export type ImportedInvoice = Omit<Draft, 'supplierId' | 'lines'> & { reference: string; row: number; supplier: string | null; lines: ImportedLine[] };

export class ImportRejected extends Error {
  readonly errors: ImportError[];
  constructor(errors: ImportError[]) {
    super('CSV import rejected');
    this.errors = [...errors].sort((a, b) => a.row - b.row).slice(0, maxErrors);
  }
}
function reject(row: number, code: ImportError['code'], column: Column | null = null): never {
  throw new ImportRejected([{ row, column, code }]);
}

// RFC 4180: commas, optional double quotes, CRLF or LF. Returns one array of cells for each record.
export function parseRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [], cell = '', at = 0;
  const endCell = () => { record.push(cell); cell = ''; };
  const endRecord = () => {
    endCell();
    records.push(record);
    record = [];
    // Blank trailing rows are common, so the row limit is checked after they are dropped. This only bounds memory.
    if (records.length > maxRows * 5) reject(records.length, 'too_many_rows');
  };
  while (at < text.length) {
    const char = text[at]!;
    if (char === '"') {
      if (cell !== '') reject(records.length + 1, 'invalid_structure');
      for (at += 1; ; at += 1) {
        const next = text.indexOf('"', at);
        if (next < 0) reject(records.length + 1, 'invalid_structure');
        cell += text.slice(at, next);
        at = next + 1;
        if (text[at] !== '"') break;
        cell += '"';
      }
      if (at < text.length && !/[,\r\n]/.test(text[at]!)) reject(records.length + 1, 'invalid_structure');
    } else if (char === ',') {
      endCell();
      if (record.length > importColumns.length) reject(records.length + 1, 'invalid_structure');
      at += 1;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[at + 1] !== '\n') reject(records.length + 1, 'invalid_structure');
      endRecord();
      at += char === '\r' ? 2 : 1;
    } else {
      let end = at;
      while (end < text.length && !/[",\r\n]/.test(text[end]!)) end += 1;
      cell += text.slice(at, end);
      at = end;
    }
  }
  if (cell !== '' || record.length) endRecord();
  return records;
}

function decode(bytes: Uint8Array) {
  try {
    // The decoder also removes a byte order mark.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return reject(1, 'invalid_encoding');
  }
}

const invoiceColumns = ['supplier', 'invoice_number', 'invoice_date', 'currency', 'freight_basis', 'invoice_discount', 'fees', 'total'] as const;
const shape = draftInput.shape;
const lineShape = shape.lines.element.shape;
// Suppliers, products and packs are matched by name, under the same rules as when they are created.
const nameShape = supplierCreate.shape.name;

export function readInvoices(bytes: Uint8Array): ImportedInvoice[] {
  const records = parseRecords(decode(bytes));
  if (!records.length) reject(1, 'empty_file');
  const header = records[0]!.map(name => name.trim().toLowerCase());
  if (header.length !== importColumns.length || importColumns.some(column => !header.includes(column))) reject(1, 'invalid_header');
  const rows: { row: number; cells: Cells }[] = [];
  const errors: ImportError[] = [];
  for (const [index, record] of records.entries()) {
    if (index === 0 || record.every(cell => cell.trim() === '')) continue;
    if (record.length !== header.length) {
      errors.push({ row: index + 1, column: null, code: 'invalid_structure' });
      continue;
    }
    rows.push({ row: index + 1, cells: Object.fromEntries(header.map((name, i) => [name, record[i]!.trim()])) as Cells });
  }
  if (rows.length > maxRows) reject(rows[maxRows]!.row, 'too_many_rows');
  if (!rows.length && !errors.length) reject(1, 'empty_file');

  const invoices = new Map<string, { first: Cells; invoice: ImportedInvoice }>();
  for (const { row, cells } of rows) {
    const read = <T>(column: Column, schema: { safeParse(value: unknown): { success: boolean; data?: unknown } }, code: ImportError['code'],
      convert: (text: string) => unknown = text => text): T | null => {
      if (cells[column] === '') return null;
      const result = schema.safeParse(convert(cells[column]));
      if (result.success) return result.data as T;
      errors.push({ row, column, code });
      return null;
    };
    if (cells.invoice_ref === '') {
      errors.push({ row, column: 'invoice_ref', code: 'required' });
      continue;
    }
    let entry = invoices.get(cells.invoice_ref);
    if (!entry) {
      if (!shape.invoiceNumber.safeParse(cells.invoice_ref).success) errors.push({ row, column: 'invoice_ref', code: 'invalid_text' });
      const invoice: ImportedInvoice = {
        reference: cells.invoice_ref, row, supplier: read('supplier', nameShape, 'invalid_text'),
        invoiceNumber: read('invoice_number', shape.invoiceNumber, 'invalid_text'), date: read('invoice_date', shape.date, 'invalid_date'),
        currency: read('currency', shape.currency, 'invalid_choice'), freightBasis: read('freight_basis', shape.freightBasis, 'invalid_choice'),
        headerDiscount: read('invoice_discount', shape.headerDiscount, 'invalid_amount'), fees: read('fees', shape.fees, 'invalid_amount'),
        total: read('total', shape.total, 'invalid_amount'), lines: [],
      };
      entry = { first: cells, invoice };
      invoices.set(cells.invoice_ref, entry);
    } else {
      for (const column of invoiceColumns) {
        if (cells[column] !== entry.first[column]) errors.push({ row, column, code: 'conflicting_value' });
      }
    }
    const { lines } = entry.invoice;
    if (lines.length === maxLines) errors.push({ row, column: null, code: 'too_many_lines' });
    const unit = read<ImportedLine['unit']>('unit', lineShape.unit, 'invalid_choice');
    const pack = read<string>('pack_name', nameShape, 'invalid_text');
    if (unit === 'pack' && cells.pack_name === '') errors.push({ row, column: 'pack_name', code: 'required' });
    if (unit !== 'pack' && cells.pack_name !== '') errors.push({ row, column: 'pack_name', code: 'invalid_choice' });
    const yes: Record<string, unknown> = { yes: true, no: false };
    lines.push({
      row, unit, pack, product: read('product', nameShape, 'invalid_text'), quantity: read('quantity', lineShape.quantity, 'invalid_quantity'),
      subtotal: read('subtotal', lineShape.subtotal, 'invalid_amount'), lineDiscount: read('line_discount', lineShape.lineDiscount, 'invalid_amount'),
      discountEligible: read('discount_eligible', lineShape.discountEligible, 'invalid_choice', text => yes[text.toLowerCase()]),
      tax: read('tax', lineShape.tax, 'invalid_amount'), taxTreatment: read('tax_treatment', lineShape.taxTreatment, 'invalid_choice'),
    });
  }
  if (errors.length) throw new ImportRejected(errors);
  return [...invoices.values()].map(entry => entry.invoice);
}
