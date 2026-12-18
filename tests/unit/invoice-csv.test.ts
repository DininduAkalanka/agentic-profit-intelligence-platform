import { expect, it } from 'vitest';
import { csvCell } from '../../services/api/src/invoices/export.js';

// CSV-01 (docs/10): text that looks like a spreadsheet formula is exported as plain text.
it('encodes literal spreadsheet text and standard CSV fields without changing safe values', () => {
  for (const value of ['=1+1', '  +5', '-1', '@name', '\tlabel', '\rtitle', '\nrow', '\uFEFF=1+1', '＝1+1']) {
    expect(csvCell(value)).toBe('"' + "'" + value + '"');
  }
  expect(csvCell('A,"B"\r\nC')).toBe('"A,""B""\r\nC"');
  expect(csvCell('0007')).toBe('"0007"');
  expect(csvCell('99999999999924.01')).toBe('"99999999999924.01"');
});
