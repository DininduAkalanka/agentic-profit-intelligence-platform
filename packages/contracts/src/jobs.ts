import { z } from 'zod';
import { draftInput, evidence, headerFields } from './manual-review.ts';
import { id } from './tenancy.ts';
import { jobError, jobState, sourceType } from './sources.ts';

// The internal worker protocol (docs/16). Only the API serves it, never through the public ingress.
export const leaseSeconds = 120;
const leaseVersion = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const leaseToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const leaseInput = z.strictObject({ leaseVersion, leaseToken });

export const claimed = z.strictObject({
  jobId: id, leaseVersion, leaseToken, leaseUntil: z.iso.datetime({ offset: true }), attempt: z.number().int().min(1).max(2),
  mediaType: sourceType, schemaVersion: z.literal(1),
});
export const claimResult = z.strictObject({ job: claimed.nullable() });
export const renewed = z.strictObject({ leaseUntil: z.iso.datetime({ offset: true }) });

// A proposal fills in what the document says. Suppliers, products and pack sizes are matched by deterministic code
// and a person later (docs/05), so the worker leaves every catalog link empty and cannot name a pack.
export const proposal = draftInput.refine(draft => draft.supplierId === null && draft.lines.every(line =>
  line.productId === null && (line.mappingId ?? null) === null && line.unit !== 'pack'), { message: 'catalog_link' });

// Every proposed value cites exactly one line of the file, and nothing is cited for a value left unknown (docs/05).
export const cited = (input: { draft: z.infer<typeof proposal>; evidence: z.infer<typeof evidence>[] }) => {
  const stated = [...headerFields.filter(field => input.draft[field] !== null), ...input.draft.lines.map((_, index) => 'lines.' + index)];
  return input.evidence.length === stated.length && stated.every(field => input.evidence.some(item => item.field === field));
};
export const resultInput = leaseInput.extend({ operationId: id, draft: proposal, evidence: z.array(evidence).max(107) })
  .refine(cited, { message: 'evidence_mismatch' });
export const failureInput = leaseInput.extend({ operationId: id,
  error: jobError.exclude(['lease_expired', 'document_changed', 'source_infected', 'scan_failed']), retryable: z.boolean() });
export const jobOutcome = z.strictObject({ state: jobState });
// Paid for before each model call (docs/16): at most 8000 tokens a call. A refusal ends the lease, so no call follows.
export const maxReservationTokens = 8000;
export const reserveInput = leaseInput.extend({ operationId: id, tokens: z.number().int().min(1).max(maxReservationTokens) });
export const reservation = z.strictObject({ outcome: z.enum(['granted', 'quota_blocked']), tokens: z.number().int().min(0).max(maxReservationTokens) });
export const jobSchemas = { LeaseInput: leaseInput, ClaimResult: claimResult, LeaseRenewal: renewed, JobResult: resultInput,
  JobFailure: failureInput, JobOutcome: jobOutcome, TokenReservation: reserveInput, TokenAllowance: reservation };
