import { describe, expect, it } from 'vitest';
import { exportFileName, joinCsvPages } from '../app/invoices/export-format';

const header = 'document_id,approved_revision,invoice_number,invoice_date,supplier,currency,total';

describe('joinCsvPages', () => {
  it('keeps one header and every row, in order', () => {
    const joined = joinCsvPages([header + '\r\n"a","1"\r\n"b","2"\r\n', header + '\r\n"c","1"\r\n']);
    expect(joined).toEqual({ csv: header + '\r\n"a","1"\r\n"b","2"\r\n"c","1"\r\n', rows: 3 });
  });

  it('counts no rows when nothing is approved', () => {
    expect(joinCsvPages([header + '\r\n'])).toEqual({ csv: header + '\r\n', rows: 0 });
  });

  it('refuses pages whose columns differ, rather than mixing them', () => {
    expect(() => joinCsvPages([header + '\r\n', 'other,columns\r\n'])).toThrow();
  });
});

describe('exportFileName', () => {
  it('names the file after the workspace and the day, with safe characters only', () => {
    expect(exportFileName('Corner Café', new Date('2026-12-19T12:00:00Z'))).toBe('approved-invoices-corner-cafe-2026-12-19.csv');
    expect(exportFileName('../ «Shop» #1', new Date('2026-01-02T12:00:00Z'))).toBe('approved-invoices-shop-1-2026-01-02.csv');
    expect(exportFileName('★★★', new Date('2026-01-02T12:00:00Z'))).toBe('approved-invoices-2026-01-02.csv');
  });
});
