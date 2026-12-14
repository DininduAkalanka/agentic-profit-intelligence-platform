import type { Source, SourceType } from './api';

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
