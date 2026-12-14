import { createHash, randomUUID } from 'node:crypto';
import { sourceReceipt, type SourceType } from '@profitguard/contracts/sources';
import { failure, type TenantAccess } from '../tenancy/access.js';
import type { Identity } from '../tenancy/session.js';
import { audit, once, requireReviewer } from '../invoices/review.js';
import { inspectSource } from './inspect.js';
import type { SourceStore } from './store.js';
import { summary } from './summary.js';

// Receive an invoice file: check it, store it privately, then record the document, its file and a job in one
// transaction. A file is written before that transaction, so it is removed again unless the transaction commits
// a new document. A crash in between can leave a file with no record; nothing reads such a file.
export async function receiveSource(access: TenantAccess, store: SourceStore | null, actor: Identity, tenantId: string,
  key: string, mediaType: SourceType, bytes: Buffer) {
  if (!store) throw failure(503, 'source_storage_unavailable');
  // Refuse a caller who cannot upload before writing anything.
  await access.transact(actor, tenantId, tx => requireReviewer(tx));
  const inspection = inspectSource(mediaType, bytes);
  if (!inspection.ok) throw failure(422, inspection.code);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const storageKey = randomUUID();
  try {
    await store.put(tenantId, storageKey, bytes);
  } catch {
    await store.remove(tenantId, storageKey).catch(() => undefined);
    throw failure(503, 'source_storage_unavailable');
  }
  let kept = false;
  try {
    const result = await access.transact(actor, tenantId, tx => once(tx, tenantId,
      { operation: 'upload', key, input: { mediaType, sha256 } }, sourceReceipt.parse, async membershipId => {
        const doc = await tx.manualDocument.create({ data: { tenantId } });
        await tx.manualDraft.create({ data: { tenantId, documentId: doc.id, revision: 1 } });
        await tx.sourceFile.create({ data: { tenantId, documentId: doc.id, storageKey, mediaType, bytes: bytes.length, sha256,
          uploadedBy: membershipId } });
        const job = await tx.job.create({ data: { tenantId, documentId: doc.id, kind: 'extract' } });
        await audit(tx, doc.id, 'manual_uploaded', 1, `Uploaded ${mediaType}, ${bytes.length} bytes, sha256 ${sha256}`);
        return { documentId: doc.id, revision: 1 as const, state: 'needs_review' as const,
          source: summary({ mediaType, bytes: bytes.length, sha256, scanState: 'pending' }, job) };
      }));
    kept = !result.replay;
    return result;
  } finally {
    if (!kept) await store.remove(tenantId, storageKey).catch(() => undefined);
  }
}
