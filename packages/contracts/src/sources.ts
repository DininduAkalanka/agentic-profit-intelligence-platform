import { z } from 'zod';
import { id } from './tenancy.ts';

// An invoice file is a PDF, PNG or JPEG of at most 10 MiB. FR-02 also caps a PDF at ten pages,
// which only the worker's sandboxed parser can count: a longer one fails its job and is typed in by hand.
export const maxSourceBytes = 10 * 1024 * 1024;
export const sourceTypes = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export const sourceType = z.enum(sourceTypes);
export type SourceType = z.infer<typeof sourceType>;

// docs/16 and engineering/AGENTIC_WORKFLOW: a job waits for the scan, is queued, runs under a lease, then hands a
// proposed draft to a person or fails. A failed or unread file can always be typed in by hand.
export const jobState = z.enum(['awaiting_scan', 'queued', 'extracting', 'needs_review', 'failed', 'quota_blocked']);
export const jobError = z.enum(['extraction_failed', 'timeout', 'malformed_result', 'lease_expired', 'document_changed',
  'source_unavailable', 'unsupported_document', 'source_infected', 'scan_failed']);

export const sourceSummary = z.strictObject({
  mediaType: sourceType,
  bytes: z.number().int().min(1).max(maxSourceBytes),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  // Nothing reads a file before ClamAV finds it clean. An infected file is never read; one that could not be
  // scanned after three attempts is typed in by hand.
  scan: z.enum(['pending', 'clean', 'infected', 'failed']),
  jobId: id,
  job: jobState,
  jobError: jobError.nullable().default(null),
  // The file was deleted after the retention period. Its type, size and checksum, and every typed value, stay.
  expired: z.boolean().default(false),
});

export const sourceReceipt = z.strictObject({
  documentId: id, revision: z.literal(1), state: z.literal('needs_review'), source: sourceSummary,
});

export const sourceSchemas = { SourceSummary: sourceSummary, SourceReceipt: sourceReceipt };
export type SourceSummary = z.infer<typeof sourceSummary>;
