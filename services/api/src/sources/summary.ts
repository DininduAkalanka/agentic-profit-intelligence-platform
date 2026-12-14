import type { SourceSummary, SourceType } from '@profitguard/contracts/sources';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;
type FileRow = { mediaType: string; bytes: number; sha256: string; scanState: string };
type JobRow = { id: string; state: string };

export function summary(file: FileRow, job: JobRow): SourceSummary {
  return { mediaType: file.mediaType as SourceType, bytes: file.bytes, sha256: file.sha256, scan: file.scanState as 'pending',
    jobId: job.id, job: job.state as 'awaiting_scan' };
}

// The uploaded files behind these documents, by document ID. The storage key never leaves the API.
export async function sourcesOf(tx: Tx, tenantId: string, documentIds: string[]) {
  if (documentIds.length === 0) return new Map<string, SourceSummary>();
  const files = await tx.sourceFile.findMany({ where: { tenantId, documentId: { in: documentIds } },
    select: { documentId: true, mediaType: true, bytes: true, sha256: true, scanState: true,
      jobs: { where: { kind: 'extract' }, select: { id: true, state: true } } } });
  return new Map(files.flatMap(file => file.jobs[0] ? [[file.documentId, summary(file, file.jobs[0])] as const] : []));
}
