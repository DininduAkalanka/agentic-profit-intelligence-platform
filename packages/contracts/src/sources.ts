import { z } from 'zod';
import { id } from './tenancy.ts';

// An invoice file is a PDF, PNG or JPEG of at most 10 MiB. FR-02 also caps a PDF at ten pages,
// which only the sandboxed parser can count, so the file waits for that check and a virus scan.
export const maxSourceBytes = 10 * 1024 * 1024;
export const sourceTypes = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export const sourceType = z.enum(sourceTypes);
export type SourceType = z.infer<typeof sourceType>;

export const sourceSummary = z.strictObject({
  mediaType: sourceType,
  bytes: z.number().int().min(1).max(maxSourceBytes),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  // Nothing reads a file before it is scanned, and no scanner is set up yet.
  scan: z.literal('pending'),
  jobId: id,
  job: z.literal('awaiting_scan'),
});

export const sourceReceipt = z.strictObject({
  documentId: id, revision: z.literal(1), state: z.literal('needs_review'), source: sourceSummary,
});

export const sourceSchemas = { SourceSummary: sourceSummary, SourceReceipt: sourceReceipt };
export type SourceSummary = z.infer<typeof sourceSummary>;
