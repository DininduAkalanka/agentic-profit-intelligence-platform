import { createHash } from 'node:crypto';
import { draftInput, evidence, manualRecord, type Draft, type Evidence, type ManualRecord } from '@profitguard/contracts/manual-review';
import { manualDraftSchema } from '@profitguard/contracts';
import { Prisma, type ManualDocument } from '../generated/prisma/client.js';
import { failure } from '../tenancy/access.js';
import { duplicateRule, findDuplicates, normalizedNumber } from './duplicates.js';
import { evaluateDraft } from './finance.js';
import { sourcesOf } from '../sources/summary.js';

type Tx = Prisma.TransactionClient;
type Operation = 'create' | 'approve' | 'reject' | 'amend' | 'import' | 'distinct' | 'upload';
type Receipt = { operation: Operation; key: string; documentId?: string; input: object };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function requireReviewer(tx: Tx, write = false) {
  if (write) {
    const [actor] = await tx.$queryRaw<{ id: string | null }[]>`SELECT guard.lock_reviewer() AS id`;
    if (!actor?.id) throw failure(403, 'reviewer_required');
    return actor.id;
  }
  const [actor] = await tx.$queryRaw<{ role: string | null }[]>`SELECT guard.member_role()::text AS role`;
  if (!actor?.role || actor.role === 'viewer') throw failure(403, 'reviewer_required');
}

export async function operationLock(tx: Tx, scope: string) {
  await tx.$queryRaw`SELECT 1::int FROM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${scope}, 0))`;
}

export async function once<T extends object>(tx: Tx, tenantId: string, receipt: Receipt,
  parseResult: (result: unknown) => T, run: (membershipId: string) => Promise<T>) {
  const membershipId = (await requireReviewer(tx, true))!;
  const { operation, key } = receipt;
  const requestDigest = digest([receipt.documentId ?? null, receipt.input]);
  await operationLock(tx, 'manual-receipt/' + tenantId + '/' + operation + '/' + key);
  const existing = await tx.manualReceipt.findUnique({ where: { tenantId_operation_key: { tenantId, operation, key } } });
  if (existing) {
    if (existing.requestDigest !== requestDigest || existing.membershipId !== membershipId) {
      throw failure(409, 'idempotency_conflict');
    }
    return { value: parseResult(existing.response), replay: true };
  }
  const value = await run(membershipId);
  await tx.manualReceipt.create({ data: { tenantId, operation, key, membershipId, requestDigest,
    response: value as Prisma.InputJsonObject } });
  return { value, replay: false };
}

export function audit(tx: Tx, documentId: string, action: string, revision: number, reason?: string) {
  return tx.$executeRaw`SELECT guard.record_manual_event(${documentId}::uuid,${action},${revision}::int,${reason ?? null}::text)`;
}

async function getDocument(tx: Tx, tenantId: string, id: string, lock = false) {
  if (lock) await tx.$queryRaw`SELECT id FROM public.manual_documents WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
  const doc = await tx.manualDocument.findUnique({ where: { tenantId_id: { tenantId, id } } });
  if (!doc) throw failure(404, 'document_unavailable');
  return doc;
}

async function readDraft(tx: Tx, doc: ManualDocument, revision = doc.revision) {
  const snapshot = await tx.manualDraft.findUniqueOrThrow({
    where: { tenantId_documentId_revision: { tenantId: doc.tenantId, documentId: doc.id, revision } },
  });
  return { snapshot, draft: snapshot.payload === null ? null : draftInput.parse(snapshot.payload) };
}

// The file's own words behind the worker's proposal, for each value that still stands as proposed. Once a person
// changes a value, the line no longer speaks for it.
async function evidenceOf(tx: Tx, doc: ManualDocument, draft: Draft | null): Promise<Evidence[]> {
  if (!draft) return [];
  const proposed = await tx.manualDraft.findFirst({ where: { tenantId: doc.tenantId, documentId: doc.id, evidence: { not: Prisma.DbNull } },
    orderBy: { revision: 'desc' } });
  if (!proposed) return [];
  const original = draftInput.parse(proposed.payload);
  const stands = (field: string) => {
    if (!field.startsWith('lines.')) return original[field as keyof Draft] === draft[field as keyof Draft];
    const line: Record<string, unknown> | undefined = draft.lines[Number(field.slice(6))];
    // Filling in what the file left out, such as the product, does not change what was read.
    return !!line && Object.entries(original.lines[Number(field.slice(6))] ?? {}).every(([key, value]) => value === null || line[key] === value);
  };
  return evidence.array().parse(proposed.evidence).filter(item => stands(item.field));
}

function publicState(doc: ManualDocument) {
  return { documentId: doc.id, revision: doc.revision, state: doc.state as ManualRecord['state'],
    approvedRevision: doc.approvedRevision, invoiceNumber: doc.invoiceNumber };
}

async function record(tx: Tx, doc: ManualDocument): Promise<ManualRecord> {
  const { snapshot, draft } = await readDraft(tx, doc);
  const { reason, difference } = await evaluateDraft(tx, doc.tenantId, snapshot.id, draft);
  const approvedDraft = doc.approvedRevision !== null && doc.approvedRevision !== doc.revision
    ? (await readDraft(tx, doc, doc.approvedRevision)).draft : null;
  const shown = doc.state === 'rejected' && approvedDraft ? { invoiceNumber: approvedDraft.invoiceNumber } : {};
  const duplicates = doc.state === 'needs_review' ? await findDuplicates(tx, doc.tenantId, doc.id, doc.revision, draft) : [];
  const source = (await sourcesOf(tx, doc.tenantId, [doc.id])).get(doc.id) ?? null;
  return { ...publicState(doc), ...shown, source, draft, approvedDraft, validation: { reason, difference },
    evidence: await evidenceOf(tx, doc, draft), duplicates };
}

function expectOpen(doc: ManualDocument, revision: number) {
  if (doc.revision !== revision || doc.state !== 'needs_review') throw failure(409, 'revision_conflict');
}

export async function listDocuments(tx: Tx, tenantId: string, after?: string) {
  await requireReviewer(tx);
  const cursor = after ? await tx.manualDocument.findUnique({ where: { tenantId_id: { tenantId, id: after } } }) : null;
  if (after && !cursor) throw failure(422, 'invalid_cursor');
  const documents = await tx.manualDocument.findMany({
    where: { tenantId, ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 101 });
  const page = documents.slice(0, 100);
  // A rejected amendment leaves its earlier approval in effect, so the list shows the approved number.
  const effective = page.flatMap(doc => doc.state === 'rejected' && doc.approvedRevision !== null
    ? [{ documentId: doc.id, revision: doc.approvedRevision }] : []);
  const approvals = effective.length ? await tx.manualDraft.findMany({ where: { tenantId, OR: effective } }) : [];
  const numbers = new Map(approvals.map(row => [row.documentId, draftInput.parse(row.payload).invoiceNumber]));
  const sources = await sourcesOf(tx, tenantId, page.map(doc => doc.id));
  const items = page.map(doc => ({ ...publicState(doc), invoiceNumber: numbers.get(doc.id) ?? doc.invoiceNumber,
    source: sources.get(doc.id) ?? null }));
  return { items, nextCursor: documents.length > 100 ? documents[99]!.id : null };
}

export function createDocument(tx: Tx, tenantId: string, key: string) {
  return once(tx, tenantId, { operation: 'create', key, input: { mode: 'manual' } }, manualDraftSchema.parse, async () => {
    const doc = await tx.manualDocument.create({ data: { tenantId } });
    await tx.manualDraft.create({ data: { tenantId, documentId: doc.id, revision: 1 } });
    await audit(tx, doc.id, 'manual_created', 1);
    return { documentId: doc.id, revision: 1 as const, state: 'needs_review' as const };
  });
}

export async function readDocument(tx: Tx, tenantId: string, id: string) {
  await requireReviewer(tx);
  return record(tx, await getDocument(tx, tenantId, id));
}

async function appendDraft(tx: Tx, doc: ManualDocument, draft: Draft, event: string, reason?: string) {
  if (doc.revision === 2147483647) throw failure(409, 'revision_limit');
  const revision = doc.revision + 1;
  await tx.manualDraft.create({ data: { tenantId: doc.tenantId, documentId: doc.id, revision, payload: draft } });
  const next = await tx.manualDocument.update({ where: { id: doc.id },
    data: { revision, state: 'needs_review', invoiceNumber: draft.invoiceNumber } });
  await audit(tx, doc.id, event, revision, reason);
  return record(tx, next);
}

export async function saveDocument(tx: Tx, tenantId: string, id: string, input: { expectedRevision: number; draft: Draft }) {
  await requireReviewer(tx, true);
  const doc = await getDocument(tx, tenantId, id, true);
  expectOpen(doc, input.expectedRevision);
  if (doc.approvedRevision !== null) {
    const { draft } = await readDraft(tx, doc, doc.approvedRevision);
    if (draft?.supplierId !== input.draft.supplierId) throw failure(422, 'approved_supplier_locked');
  }
  return appendDraft(tx, doc, input.draft, 'manual_edited');
}

async function approve(tx: Tx, doc: ManualDocument, approvedBy: string, reason: string) {
  const { tenantId } = doc;
  const { snapshot, draft } = await readDraft(tx, doc);
  const result = await evaluateDraft(tx, tenantId, snapshot.id, draft);
  const supplierId = draft?.supplierId;
  if (!result.approvedLines || !supplierId || !draft?.date || !draft.currency || !draft.invoiceNumber || !draft.total
    || !draft.headerDiscount || !draft.fees || !draft.freightBasis) {
    throw failure(422, result.reason ?? 'incomplete_draft');
  }
  const [whole, cents = ''] = draft.total.split('.');
  const business = [supplierId, normalizedNumber(draft.invoiceNumber), draft.currency, whole + '.' + cents.padEnd(2, '0')];
  await operationLock(tx, 'manual-business-key/' + tenantId + '/' + digest(business));
  const duplicates = await findDuplicates(tx, tenantId, doc.id, doc.revision, draft);
  if (duplicates.some(duplicate => duplicate.distinctReason === null)) throw failure(409, 'duplicate_invoice');
  // The key is unique in the database. Only an invoice that a reviewer marked as different gets a key of its own.
  const key = digest(duplicates.length ? [...business, doc.id] : business);
  if (doc.approvedRevision === null) await tx.invoice.create({ data: { id: doc.id, tenantId, supplierId } });
  await tx.invoiceRevision.create({ data: { id: snapshot.id, tenantId, supplierId, invoiceId: doc.id, revision: doc.revision,
    invoiceDate: new Date(draft.date + 'T00:00:00.000Z'), currency: draft.currency, invoiceNumber: draft.invoiceNumber, total: draft.total,
    headerDiscount: draft.headerDiscount, fees: draft.fees, freightBasis: draft.freightBasis, approvedBy, reason } });
  await tx.invoiceLine.createMany({ data: result.approvedLines.map(line => ({ tenantId, supplierId, revisionId: snapshot.id, ...line })) });
  const approved = await tx.manualDocument.update({ where: { id: doc.id },
    data: { state: 'approved', approvedRevision: doc.revision, approvedKey: key } });
  await audit(tx, doc.id, 'manual_approved', doc.revision, reason);
  const source = (await sourcesOf(tx, tenantId, [doc.id])).get(doc.id) ?? null;
  return { ...publicState(approved), source, draft, approvedDraft: null, validation: { reason: null, difference: result.difference },
    evidence: await evidenceOf(tx, approved, draft), duplicates: [] };
}

export async function markDistinct(tx: Tx, tenantId: string, id: string, key: string,
  input: { expectedRevision: number; duplicateId: string; duplicateRevision: number; reason: string }) {
  return (await once(tx, tenantId, { operation: 'distinct', key, documentId: id, input }, manualRecord.parse, async decidedBy => {
    const doc = await getDocument(tx, tenantId, id, true);
    expectOpen(doc, input.expectedRevision);
    const { draft } = await readDraft(tx, doc);
    const match = (await findDuplicates(tx, tenantId, id, doc.revision, draft))
      .find(duplicate => duplicate.documentId === input.duplicateId && duplicate.revision === input.duplicateRevision);
    if (!match) throw failure(409, 'revision_conflict');
    if (match.distinctReason === null) {
      await tx.duplicateDecision.create({ data: { tenantId, documentId: id, revision: doc.revision, otherId: match.documentId,
        otherRevision: match.revision, ruleVersion: duplicateRule, reason: input.reason, decidedBy } });
      await audit(tx, id, 'manual_marked_distinct', doc.revision, input.reason);
    }
    return record(tx, doc);
  })).value;
}

export async function decideDocument(tx: Tx, tenantId: string, id: string, key: string, operation: 'approve' | 'reject',
  input: { expectedRevision: number; reason: string }) {
  return (await once(tx, tenantId, { operation, key, documentId: id, input }, manualRecord.parse, async membershipId => {
    const doc = await getDocument(tx, tenantId, id, true);
    expectOpen(doc, input.expectedRevision);
    if (operation === 'approve') return approve(tx, doc, membershipId, input.reason);
    const rejected = await tx.manualDocument.update({ where: { id }, data: { state: 'rejected' } });
    await audit(tx, id, 'manual_rejected', doc.revision, input.reason);
    return record(tx, rejected);
  })).value;
}

export async function amendInvoice(tx: Tx, tenantId: string, id: string, key: string,
  input: { expectedApprovedRevision: number; reason: string }) {
  return (await once(tx, tenantId, { operation: 'amend', key, documentId: id, input }, manualRecord.parse, async () => {
    const doc = await getDocument(tx, tenantId, id, true);
    if (doc.approvedRevision === null) throw failure(404, 'invoice_unavailable');
    if (doc.approvedRevision !== input.expectedApprovedRevision || doc.state === 'needs_review') throw failure(409, 'revision_conflict');
    const { draft } = await readDraft(tx, doc, doc.approvedRevision);
    if (!draft) throw failure(503, 'approval_unavailable');
    return appendDraft(tx, doc, draft, 'manual_amended', input.reason);
  })).value;
}
