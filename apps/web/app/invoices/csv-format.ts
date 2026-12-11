export const importTemplate = [
  'invoice_ref,supplier,invoice_number,invoice_date,currency,freight_basis,invoice_discount,fees,total,product,quantity,unit,pack_name,subtotal,line_discount,discount_eligible,tax,tax_treatment',
  '1,Example supplier,EX-001,2026-11-01,USD,excluded,0.00,0.00,44.00,Example rice,10,kg,,20.00,0.00,yes,0.00,recoverable',
  '1,Example supplier,EX-001,2026-11-01,USD,excluded,0.00,0.00,44.00,Example rice,1,pack,Bag,24.00,0.00,yes,0.00,recoverable',
].join('\r\n') + '\r\n';

export const importErrors: Record<string, string> = {
  invalid_encoding: 'The file is not UTF-8 text. Save it as "CSV UTF-8".',
  invalid_header: 'The column names do not match the template.',
  invalid_structure: 'The row does not have the right number of cells, or a quote is not closed.',
  empty_file: 'The file has no invoice rows.',
  too_many_rows: 'The file has more than 2,000 rows. Split it.',
  too_many_lines: 'The invoice has more than 100 lines.',
  required: 'A value is needed.',
  invalid_text: 'The text is too long or has characters that cannot be stored.',
  invalid_amount: 'Use a plain amount such as 1250.50.',
  invalid_quantity: 'Use a plain number such as 7 or 2.5.',
  invalid_date: 'Use a date such as 2026-11-01.',
  invalid_choice: 'The value is not one of the allowed choices.',
  conflicting_value: 'Rows of the same invoice must repeat the same value.',
  unknown_supplier: 'Add this supplier first, or check the name.',
  unknown_product: 'Add this product first, or check the name.',
  unknown_pack: 'Add this pack size first, or check the name.',
};
