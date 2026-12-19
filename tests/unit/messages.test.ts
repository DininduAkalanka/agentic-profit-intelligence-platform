import { expect, it } from 'vitest';
import { reviewReasonSchema } from '../../packages/contracts/src/schemas.ts';
import { ApiFailure, fileMessages, message, statusLabel, validationMessages } from '../../apps/web/app/invoices/api';
import type { InspectionCode } from '../../services/api/src/sources/inspect';

// Reasons produced only when two approved invoices are compared. The review screen never shows them.
const comparisonOnly = ['baseline_not_earlier', 'different_basis', 'different_currency', 'different_party', 'invalid_threshold',
  'missing_baseline', 'not_approved_purchase', 'unknown_basis', 'unknown_product', 'zero_baseline'];

it('explains every reason that can block an invoice and lists no unknown reason', () => {
  const server = ['incomplete_draft', 'supplier_unavailable', 'product_unavailable', 'mapping_unavailable', 'approved_supplier_locked', 'invalid_request',
    'name_mismatch'];
  const blocking = reviewReasonSchema.options.filter(reason => !comparisonOnly.includes(reason));
  expect(Object.keys(validationMessages).sort()).toEqual([...blocking, ...server].sort());
});

it('explains every reason an invoice file is refused', () => {
  const codes: Record<InspectionCode, true> = { empty_file: true, file_type_mismatch: true, unsafe_pdf: true, damaged_file: true, image_too_large: true };
  expect(Object.keys(fileMessages).sort()).toEqual([...Object.keys(codes), 'unsupported_media_type'].sort());
  for (const code of Object.keys(fileMessages)) expect(message(new ApiFailure(422, code))).toBe(fileMessages[code]);
  expect(message(new ApiFailure(503, 'source_storage_unavailable'))).toMatch(/not available on this server/);
});

it('does not tell the user to retry a request that was wrong', () => {
  for (const status of [400, 415, 422]) expect(message(new ApiFailure(status, 'malformed_request'))).not.toMatch(/retry/i);
  expect(message(new ApiFailure(401, 'invalid_session'))).not.toMatch(/disconnect/i);
  expect(message(new ApiFailure(503, 'database_unavailable'))).toMatch(/retry/i);
});

it('labels an invoice by what is in effect', () => {
  const row = { documentId: 'x', revision: 4, invoiceNumber: 'A' };
  expect(statusLabel({ ...row, state: 'rejected', approvedRevision: null })).toBe('Rejected');
  expect(statusLabel({ ...row, state: 'rejected', approvedRevision: 2 })).toBe('Approved · Amendment rejected');
  expect(statusLabel({ ...row, state: 'needs_review', approvedRevision: 2 })).toBe('Amendment needs review');
  expect(statusLabel({ ...row, state: 'approved', approvedRevision: 4 })).toBe('Approved');
});

it('explains each refusal from team and workspace settings in plain words', () => {
  expect(message(new ApiFailure(409, 'last_owner'))).toBe('A workspace needs at least one active owner. Make someone else an owner first.');
  expect(message(new ApiFailure(404, 'invitation_unavailable'))).toMatch(/^This invitation code does not work for your account\./);
  expect(message(new ApiFailure(404, 'member_unavailable'))).toMatch(/no longer in the workspace/);
  expect(message(new ApiFailure(422, 'name_mismatch'))).toBe('Type the workspace name exactly as shown.');
});
