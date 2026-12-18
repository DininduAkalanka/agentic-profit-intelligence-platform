import type { jobError, jobState, SourceSummary, SourceType } from '@profitguard/contracts/sources';
import type { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;
type FileRow = { mediaType: string; bytes: number; sha256: string; scanState: string; removedAt?: Date | null };
type JobRow = { id: string; state: string; safeError: string | null };

export function summary(file: FileRow, job: JobRow): SourceSummary {
  return { mediaType: file.mediaType as SourceType, bytes: file.bytes, sha256: file.sha256, scan: file.scanState as SourceSummary['scan'],
    jobId: job.id, job: job.state as z.infer<typeof jobState>, jobError: job.safeError as z.infer<typeof jobError> | null,
    expired: file.removedAt != null };
}

// The uploaded files behind these documents, by document ID. The storage key never leaves the API.
export async function sourcesOf(tx: Tx, tenantId: string, documentIds: string[]) {
  if (documentIds.length === 0) return new Map<string, SourceSummary>();
  const files = await tx.sourceFile.findMany({ where: { tenantId, documentId: { in: documentIds } },
    select: { documentId: true, mediaType: true, bytes: true, sha256: true, scanState: true, removedAt: true,
      jobs: { where: { kind: 'extract' }, select: { id: true, state: true, safeError: true } } } });
  return new Map(files.flatMap(file => file.jobs[0] ? [[file.documentId, summary(file, file.jobs[0])] as const] : []));
}
