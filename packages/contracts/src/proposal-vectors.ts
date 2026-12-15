// Shared test vectors for a worker's proposed draft. The API's zod schema and the worker's Pydantic model must both
// accept every valid proposal and refuse every invalid one. contracts:generate copies them to the Python tests.
const line = { productId: null, quantity: '2.5', unit: 'kg', subtotal: '10.00', lineDiscount: null, discountEligible: null,
  tax: '0.80', taxTreatment: 'recoverable' };
const full = { supplierId: null, invoiceNumber: 'SYN-100', date: '2026-11-03', currency: 'LKR', freightBasis: 'excluded',
  headerDiscount: '0', fees: '1.5', total: '11.50', lines: [line] };
const unknown = { supplierId: null, invoiceNumber: null, date: null, currency: null, freightBasis: null, headerDiscount: null,
  fees: null, total: null, lines: [] };

const words = (field: string, lineId = 'p1-l1', text = 'Total: 11.50') => ({ field, lineId, text });
const totalOnly = { ...unknown, total: '11.50' };
const everyField = ['invoiceNumber', 'date', 'currency', 'freightBasis', 'headerDiscount', 'fees', 'total', 'lines.0'];

export const proposalVectors = {
  // A worker's result: the draft, and one quoted line for every value it states.
  validResults: [
    { draft: unknown, evidence: [] },
    { draft: totalOnly, evidence: [words('total')] },
    { draft: full, evidence: everyField.map(field => words(field, 'p10-l2000')) },
  ],
  invalidResults: [
    { draft: totalOnly, evidence: [] },
    { draft: unknown, evidence: [words('total')] },
    { draft: totalOnly, evidence: [words('fees')] },
    { draft: totalOnly, evidence: [words('total'), words('total')] },
    { draft: full, evidence: everyField.slice(0, -1).map(field => words(field)) },
    { draft: totalOnly, evidence: [words('total', 'p11-l1')] },
    { draft: totalOnly, evidence: [words('total', 'p1-l0')] },
    { draft: totalOnly, evidence: [words('total', 'p1-l1', '')] },
    { draft: totalOnly, evidence: [words('total', 'p1-l1', 'a\u0000b')] },
    { draft: totalOnly, evidence: [words('total', 'p1-l1', 'x'.repeat(1001))] },
    { draft: totalOnly, evidence: [{ ...words('total'), confidence: 0.9 }] },
    { draft: totalOnly },
  ],
  valid: [unknown, full, { ...full, lines: [{ ...line, mappingId: null }] }],
  invalid: [
    { ...full, supplierId: '00000000-0000-4000-8000-000000000001' },
    { ...full, lines: [{ ...line, productId: '00000000-0000-4000-8000-000000000001' }] },
    { ...full, lines: [{ ...line, mappingId: '00000000-0000-4000-8000-000000000001' }] },
    { ...full, lines: [{ ...line, unit: 'pack' }] },
    { ...full, total: '1e3' },
    { ...full, total: 11.5 },
    { ...full, total: '11.505' },
    { ...full, total: '-1.00' },
    { ...full, lines: [{ ...line, quantity: '01' }] },
    { ...full, currency: 'EUR' },
    { ...full, date: '2026-02-30' },
    { ...full, date: '26-11-03' },
    { ...full, invoiceNumber: '' },
    { ...full, invoiceNumber: 'A\u0000B' },
    { ...full, invoiceNumber: 'X'.repeat(81) },
    { ...full, freightBasis: 'included' },
    { ...full, lines: [{ ...line, discountEligible: 'yes' }] },
    { ...full, confidence: 0.9 },
    { ...full, lines: [{ ...line, evidence: 'p1' }] },
    { ...full, lines: Array.from({ length: 101 }, () => line) },
    Object.fromEntries(Object.entries(full).filter(([key]) => key !== 'total')),
  ],
};
