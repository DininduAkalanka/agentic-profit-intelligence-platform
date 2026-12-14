import type { SourceType } from '@profitguard/contracts/sources';

// A first check of an uploaded file, made before it is stored. It reads only the bytes it is given and runs no
// parser or decoder. It cannot see inside compressed PDF streams and cannot count pages, so it never makes a file
// safe to open: every file waits for a virus scan and the sandboxed parser (docs/09, docs/16) before anything reads it.

export type Inspection = { ok: true } | { ok: false; code: InspectionCode };
export type InspectionCode = 'empty_file' | 'file_type_mismatch' | 'unsafe_pdf' | 'damaged_file' | 'image_too_large';

// About 40 megapixels, beyond any phone photo of an invoice. Larger images are refused before anything decodes them.
export const maxPixels = 40_000_000;

// PDF features that run code, hide content or carry other files. A name may spell a letter as #xx, so names are decoded first.
const unsafeNames = new Set(['Encrypt', 'JavaScript', 'JS', 'Launch', 'EmbeddedFile', 'EmbeddedFiles', 'RichMedia', 'XFA',
  'SubmitForm', 'ImportData', 'GoToE', 'Sound', 'Movie']);

export function inspectSource(mediaType: SourceType, bytes: Uint8Array): Inspection {
  if (bytes.length === 0) return { ok: false, code: 'empty_file' };
  if (detect(bytes) !== mediaType) return { ok: false, code: 'file_type_mismatch' };
  if (mediaType === 'application/pdf') return inspectPdf(bytes);
  if (mediaType === 'image/png') return inspectPng(bytes);
  return inspectJpeg(bytes);
}

function detect(bytes: Uint8Array): SourceType | null {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return 'application/pdf';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  return null;
}

function inspectPdf(bytes: Uint8Array): Inspection {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  if (!/^%PDF-[12]\.[0-9]/.test(text) || !text.slice(-1024).includes('%%EOF')) return { ok: false, code: 'damaged_file' };
  for (const match of text.matchAll(/\/([^\s/<>[\]()%{}]+)/g)) {
    if (unsafeNames.has(decodeName(match[1]!))) return { ok: false, code: 'unsafe_pdf' };
  }
  return { ok: true };
}

function decodeName(name: string) {
  return name.replace(/#([0-9a-fA-F]{2})/g, (_whole, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function inspectPng(bytes: Uint8Array): Inspection {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const iend = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  if (bytes.length < 8 + 25 + 12 || view.getUint32(8) !== 13 || ascii(bytes, 12, 4) !== 'IHDR'
    || !iend.every((byte, index) => bytes[bytes.length - 12 + index] === byte)) {
    return { ok: false, code: 'damaged_file' };
  }
  return size(view.getUint32(16), view.getUint32(20));
}

function inspectJpeg(bytes: Uint8Array): Inspection {
  if (bytes.length < 4 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return { ok: false, code: 'damaged_file' };
  let at = 2;
  // Walk the marker segments up to the start of the image data. The frame header gives the size.
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return { ok: false, code: 'damaged_file' };
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0xda) break;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) return { ok: false, code: 'damaged_file' };
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      if (length < 8) return { ok: false, code: 'damaged_file' };
      return size((bytes[at + 7]! << 8) | bytes[at + 8]!, (bytes[at + 5]! << 8) | bytes[at + 6]!);
    }
    at += 2 + length;
  }
  return { ok: false, code: 'damaged_file' };
}

function size(width: number, height: number): Inspection {
  if (width === 0 || height === 0) return { ok: false, code: 'damaged_file' };
  return width * height > maxPixels ? { ok: false, code: 'image_too_large' } : { ok: true };
}

function ascii(bytes: Uint8Array, start: number, length: number) {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}
