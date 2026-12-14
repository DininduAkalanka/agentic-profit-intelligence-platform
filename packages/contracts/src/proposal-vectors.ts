// Shared test vectors for a worker's proposed draft. The API's zod schema and the worker's Pydantic model must both
// accept every valid proposal and refuse every invalid one. contracts:generate copies them to the Python tests.
const line = { productId: null, quantity: '2.5', unit: 'kg', subtotal: '10.00', lineDiscount: null, discountEligible: null,
  tax: '0.80', taxTreatment: 'recoverable' };
const full = { supplierId: null, invoiceNumber: 'SYN-100', date: '2026-11-03', currency: 'LKR', freightBasis: 'excluded',
  headerDiscount: '0', fees: '1.5', total: '11.50', lines: [line] };
const unknown = { supplierId: null, invoiceNumber: null, date: null, currency: null, freightBasis: null, headerDiscount: null,
  fees: null, total: null, lines: [] };

export const proposalVectors = {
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
