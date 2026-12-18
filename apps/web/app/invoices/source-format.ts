import type { Evidence, JobState, Source, SourceType } from './api';

export const maxSourceBytes = 10 * 1024 * 1024;
const byExtension: Record<string, SourceType> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
const typeNames: Record<SourceType, string> = { 'application/pdf': 'PDF', 'image/png': 'PNG image', 'image/jpeg': 'JPEG image' };

// The type the browser reports, or else the one the file name implies. The API checks the content itself.
export function sourceTypeOf(file: File): SourceType | null {
  if (file.type in typeNames) return file.type as SourceType;
  if (file.type !== '') return null;
  return byExtension[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? null;
}

export function sourceLabel(source: Source) {
  const size = source.bytes < 1024 * 1024 ? Math.max(1, Math.round(source.bytes / 1024)) + ' KB'
    : (source.bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return typeNames[source.mediaType] + ', ' + size;
}

const jobText: Record<JobState, string> = {
  awaiting_scan: 'Waiting for a virus scan, so it cannot be opened or read yet.',
  queued: 'Scanned. Waiting to be read.',
  extracting: 'Being read now.',
  needs_review: 'Reading finished. Check every proposed value against the file, and type in whatever is missing.',
  failed: 'It could not be read. Type the invoice in from the file.',
  quota_blocked: 'Not read: this workspace reached its automatic reading limit. Type the invoice in from the file.',
};

// What has happened to an uploaded file. A proposal is never approved without a person.
export function jobLabel(source: Source) {
  if (source.expired) return 'The file was deleted after the retention period. Everything typed in or approved stays.';
  if (source.scan === 'infected') return 'Blocked: the virus scan flagged this file, so it will never be opened or read. Ask the supplier for a clean copy.';
  if (source.scan === 'failed') return 'The virus scan could not check this file, so it will not be read. Type the invoice in from the original.';
  if (source.job === 'failed' && source.jobError === 'unsupported_document') return 'It could not be read automatically: it may be damaged, password-protected, over 10 pages or too long. Type the invoice in from the file.';
  return jobText[source.job];
}

const fieldNames: Record<string, string> = { invoiceNumber: 'Invoice number', date: 'Invoice date', currency: 'Currency',
  freightBasis: 'Freight', headerDiscount: 'Invoice discount', fees: 'Fees', total: 'Total' };

// 'Total, page 2': which value a quoted line supports and where to find it in the file.
export function evidenceLabel(item: Evidence) {
  const name = item.field.startsWith('lines.') ? 'Line ' + (Number(item.field.slice(6)) + 1) : fieldNames[item.field] ?? item.field;
  return name + ', page ' + (/^p(\d+)-/.exec(item.lineId)?.[1] ?? '?');
}

// Still on its way: being scanned, waiting to be read, or being read. Anything else needs a person.
export function waitingForFile(source: Source | null | undefined) {
  if (!source || source.expired || source.scan === 'infected' || source.scan === 'failed') return false;
  return source.job === 'awaiting_scan' || source.job === 'queued' || source.job === 'extracting';
}

// How long to wait before asking about a file again: soon after an upload, then at most every 30 seconds.
const checkDelays = [2_000, 4_000, 8_000, 15_000, 30_000];
export function checkDelay(attempt: number) {
  return checkDelays[Math.min(attempt, checkDelays.length - 1)]!;
}
