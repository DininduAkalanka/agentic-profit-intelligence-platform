export type Role = 'owner' | 'admin' | 'reviewer' | 'viewer';
export type Currency = 'USD' | 'LKR';
export const baseUnits = ['g', 'kg', 'mL', 'L', 'each'] as const;
export type BaseUnit = typeof baseUnits[number];
export type Workspace = { id: string; name: string; role: Role; membershipId?: string };
export type Supplier = { id: string; name: string };
export type Product = { id: string; name: string; baseUnit: BaseUnit };
export type Pack = { id: string; supplierId: string; productId: string; label: string; baseUnitsPerPack: string; version: number };
export type PackInput = Omit<Pack, 'id' | 'version'> & { evidence: string };
export type Page<T> = { items: T[]; nextCursor: string | null };

export type DraftLine = {
  productId: string | null;
  quantity: string | null;
  unit: BaseUnit | 'pack' | null;
  mappingId: string | null;
  subtotal: string | null;
  lineDiscount: string | null;
  discountEligible: boolean | null;
  tax: string | null;
  taxTreatment: 'recoverable' | 'nonrecoverable' | null;
};

export type Draft = {
  supplierId: string | null;
  invoiceNumber: string | null;
  date: string | null;
  currency: Currency | null;
  freightBasis: 'excluded' | null;
  headerDiscount: string | null;
  fees: string | null;
  total: string | null;
  lines: DraftLine[];
};

export function byName<T extends { name: string }>(items: T[]) {
  return [...items].sort((a, b) => a.name.localeCompare(b.name));
}

export const emptyDraft: Draft = {
  supplierId: null, invoiceNumber: null, date: null, currency: null, freightBasis: null,
  headerDiscount: null, fees: null, total: null, lines: [],
};

export type Summary = {
  documentId: string;
  revision: number;
  state: 'needs_review' | 'approved' | 'rejected';
  approvedRevision: number | null;
  invoiceNumber: string | null;
  source?: Source | null;
};

export type SourceType = 'application/pdf' | 'image/png' | 'image/jpeg';
// An uploaded file. It waits for a virus scan, and nothing reads it before then.
export type JobState = 'awaiting_scan' | 'queued' | 'extracting' | 'needs_review' | 'failed' | 'quota_blocked';
export type Source = { mediaType: SourceType; bytes: number; sha256: string; scan: 'pending' | 'clean' | 'infected' | 'failed'; jobId: string; job: JobState;
  jobError?: string | null; expired?: boolean };

export type Duplicate = {
  documentId: string; revision: number; invoiceNumber: string; date: string; currency: Currency; total: string; lines: number;
  distinctReason: string | null;
};

// The words in the uploaded file behind a value that was read automatically.
export type Evidence = { field: string; lineId: string; text: string };

export type Invoice = Summary & {
  evidence?: Evidence[];
  duplicates?: Duplicate[];
  draft: Draft | null;
  approvedDraft: Draft | null;
  validation: { reason: string | null; difference: string | null };
};

export const states: Record<Summary['state'], string> = {
  needs_review: 'Needs review', approved: 'Approved', rejected: 'Rejected',
};

// An approval stays in effect while its amendment is open or after it is rejected.
export function statusLabel(item: Summary) {
  if (item.approvedRevision === null || item.state === 'approved') return states[item.state];
  return item.state === 'rejected' ? 'Approved · Amendment rejected' : 'Amendment needs review';
}

export type ImportError = { row: number; column: string | null; code: string };

export class ApiFailure extends Error {
  constructor(readonly status: number, readonly code: string | null, readonly errors: ImportError[] = []) {
    super('Invoice API request failed');
  }
}

export function message(error: unknown) {
  if (!(error instanceof ApiFailure)) return 'The invoice API could not be reached. Check the local stack and retry.';
  switch (error.status) {
    case 401: return 'Your session is invalid or expired. Enter a fresh synthetic session.';
    case 403: if (error.code === 'export_role_required') return 'Only owners and admins can download approved invoices.';
      return 'Your workspace role does not allow this action.';
    case 404:
      if (error.code === 'invitation_unavailable') return 'This invitation code does not work for your account. It may have been used or revoked, its 24 hours may have passed, or it was sent to another email.';
      if (error.code === 'member_unavailable') return 'This person is no longer in the workspace. Open Team and settings again to see the latest list.';
      return 'This record is unavailable in the selected workspace.';
    case 409:
      if (error.code === 'duplicate_invoice') return 'An approved invoice has the same supplier, number, currency and total. Compare them before you approve.';
      if (error.code === 'duplicate_supplier') return 'A supplier with this name already exists. Choose it from the supplier list.';
      if (error.code === 'duplicate_product') return 'A product with this name already exists. Choose it from the product list.';
      if (error.code === 'pack_unchanged') return 'This pack size is already saved. Choose it on the invoice line.';
      if (error.code === 'last_owner') return 'A workspace needs at least one active owner. Make someone else an owner first.';
      if (error.code === 'alert_changed') return 'This alert has changed. The list now shows its latest state.';
      return 'The request conflicts with a saved change. Reload the latest revision before editing again.';
    case 413: return 'The draft or file exceeds the allowed size.';
    case 503: if (error.code === 'source_storage_unavailable') return 'File uploads are not available on this server. Type the invoice in instead.';
      return 'The invoice API is temporarily unavailable. Retry the same action.';
    case 400: case 415: case 422: return validationMessages[error.code ?? ''] ?? fileMessages[error.code ?? ''] ?? 'Review the saved fields and totals before trying again.';
    case 429: return 'The local API is busy. Wait a moment and retry.';
    case 500: return 'The server could not complete this action, and retrying will not help. Reload the latest revision.';
    default: return 'The invoice API is temporarily unavailable. Retry the same action.';
  }
}

type RequestOptions = { method?: string; body?: unknown; key?: string; file?: File; fileType?: string };

export async function api<T>(token: string, path: string, options: RequestOptions = {}): Promise<T> {
  const response = await send(token, path, options, 'application/json');
  return response.json() as Promise<T>;
}

// One page of a CSV export and the cursor for the next page, if any.
export async function apiCsv(token: string, path: string) {
  const response = await send(token, path, {}, 'text/csv');
  return { text: await response.text(), next: response.headers.get('X-Next-Cursor') };
}

async function send(token: string, path: string, options: RequestOptions, accept: string) {
  const response = await fetch('/api/v1' + path, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: accept,
      ...(options.file ? { 'Content-Type': options.fileType ?? 'text/csv' } : options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.key ? { 'Idempotency-Key': options.key } : {}),
    },
    body: options.file ?? (options.body === undefined ? null : JSON.stringify(options.body)),
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(options.file ? 60_000 : 15_000),
  });
  if (!response.ok) {
    const problem: unknown = await response.json().catch(() => null);
    const code = problem && typeof problem === 'object' && 'code' in problem && typeof problem.code === 'string'
      ? problem.code : null;
    const errors = problem && typeof problem === 'object' && 'errors' in problem && Array.isArray(problem.errors)
      ? problem.errors as ImportError[] : [];
    throw new ApiFailure(response.status, code, errors);
  }
  return response;
}

export function tenantPath(tenantId: string) {
  return '/tenants/' + encodeURIComponent(tenantId);
}

export function documentPath(tenantId: string, documentId: string) {
  return tenantPath(tenantId) + '/documents/' + encodeURIComponent(documentId);
}

export function nextPage(path: string, cursor: string | null) {
  return cursor ? path + '?after=' + encodeURIComponent(cursor) : path;
}

export const validationMessages: Record<string, string> = {
  name_mismatch: 'Type the workspace name exactly as shown.',
  incomplete_draft: 'Complete the required invoice and line fields.',
  unknown_amount: 'Enter the amounts shown on the source. Enter zero only when the source confirms it.',
  unknown_currency: 'Choose the currency stated on the source.',
  unknown_tax: 'Enter the tax amount and tax treatment on every line.',
  invalid_invoice: 'Complete the required invoice and line fields.',
  invalid_currency_precision: 'Use at most two decimal places for each amount.',
  numeric_overflow: 'An amount or quantity is too large. Check it against the source.',
  unsupported_freight_basis: 'Confirm that the line prices exclude freight.',
  unknown_discount_basis: 'Mark the lines eligible for the invoice-level discount.',
  discount_exceeds_subtotal: 'A discount exceeds its eligible subtotal.',
  total_mismatch: 'The entered total is outside the reconciliation tolerance.',
  invalid_quantity: 'Enter a positive quantity for each line.',
  unknown_quantity: 'Enter each quantity and its unit.',
  supplier_unavailable: 'Choose an available supplier.',
  product_unavailable: 'Choose an available product for each line.',
  mapping_unavailable: 'The saved pack mapping is unavailable. Choose the unit again.',
  approved_supplier_locked: 'The supplier is fixed for an approved invoice and its amendments.',
  incompatible_unit: 'Choose units compatible with each product’s base unit.',
  unknown_pack: 'Choose a saved pack size or a direct unit on every line.',
  unexpected_pack_mapping: 'A line uses a pack size with a direct unit. Choose the unit again.',
  duplicate_line_id: 'Two lines conflict. Remove one, add it again and save.',
  invalid_request: 'A field is not in the accepted format. Check the numbers, date and text.',
};

// Why the API refused an invoice file.
export const fileMessages: Record<string, string> = {
  empty_file: 'The file is empty. Choose the invoice file again.',
  file_type_mismatch: 'The file content is not a PDF, PNG or JPEG. Choose the original file.',
  unsafe_pdf: 'This PDF is encrypted or contains scripts, attachments or forms. Print it to a new PDF or upload a photo instead.',
  damaged_file: 'The file is incomplete or damaged. Choose the original file.',
  image_too_large: 'The image has more than 40 million pixels. Upload a smaller photo.',
  unsupported_media_type: 'Choose a PDF, PNG or JPEG file.',
};
