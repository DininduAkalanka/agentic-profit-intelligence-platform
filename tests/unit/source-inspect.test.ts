import { describe, expect, it } from 'vitest';
import { inspectSource } from '../../services/api/src/sources/inspect';
import { jobLabel, sourceTypeOf } from '../../apps/web/app/invoices/source-format';
import { jpeg, pdf, png } from '../fixtures/source-files';

describe('invoice file check', () => {
  it('accepts a plain PDF, PNG and JPEG whose content matches the declared type', () => {
    expect(inspectSource('application/pdf', pdf())).toEqual({ ok: true });
    expect(inspectSource('image/png', png())).toEqual({ ok: true });
    expect(inspectSource('image/jpeg', jpeg())).toEqual({ ok: true });
    expect(inspectSource('image/jpeg', jpeg(4000, 3000, 0xc2))).toEqual({ ok: true });
  });

  it('refuses an empty file and content that is not the declared type', () => {
    expect(inspectSource('application/pdf', Buffer.alloc(0))).toEqual({ ok: false, code: 'empty_file' });
    expect(inspectSource('application/pdf', png())).toEqual({ ok: false, code: 'file_type_mismatch' });
    expect(inspectSource('image/png', jpeg())).toEqual({ ok: false, code: 'file_type_mismatch' });
    expect(inspectSource('image/jpeg', Buffer.from('<html><script>alert(1)</script></html>'))).toEqual({ ok: false, code: 'file_type_mismatch' });
    expect(inspectSource('application/pdf', Buffer.concat([Buffer.from(' '), pdf()]))).toEqual({ ok: false, code: 'file_type_mismatch' });
  });

  it('refuses a PDF that is encrypted, runs scripts or carries files, even when a name is spelled with #xx', () => {
    for (const body of ['<</Encrypt 5 0 R>>', '<</S /JavaScript /JS (app.alert(1))>>', '<</OpenAction <</S /J#61vaScript>>>>',
      '<</S /Launch /F (cmd.exe)>>', '<</Names <</EmbeddedFiles 3 0 R>>>>', '<</AcroForm <</XFA 4 0 R>>>>', '<</S /SubmitForm>>']) {
      expect(inspectSource('application/pdf', pdf(body)), body).toEqual({ ok: false, code: 'unsafe_pdf' });
    }
    // Similar names are not the same feature.
    expect(inspectSource('application/pdf', pdf('<</JSON 1 /Encrypted 2 /Type /Page>>'))).toEqual({ ok: true });
  });

  it('refuses a damaged or cut-off file', () => {
    expect(inspectSource('application/pdf', Buffer.from('%PDF-1.7\n1 0 obj <<>> endobj\n'))).toEqual({ ok: false, code: 'damaged_file' });
    expect(inspectSource('application/pdf', Buffer.from('%PDF-x.7\n%%EOF'))).toEqual({ ok: false, code: 'damaged_file' });
    expect(inspectSource('image/png', png().subarray(0, 40))).toEqual({ ok: false, code: 'damaged_file' });
    expect(inspectSource('image/png', png(0, 5))).toEqual({ ok: false, code: 'damaged_file' });
    expect(inspectSource('image/jpeg', jpeg().subarray(0, 30))).toEqual({ ok: false, code: 'damaged_file' });
    expect(inspectSource('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]))).toEqual({ ok: false, code: 'damaged_file' });
    const truncated = jpeg();
    truncated[truncated.indexOf(0xc0) + 2] = 0xff;
    expect(inspectSource('image/jpeg', truncated)).toEqual({ ok: false, code: 'damaged_file' });
  });

  it('refuses an image with more than 40 million pixels before anything decodes it', () => {
    expect(inspectSource('image/png', png(8000, 5000))).toEqual({ ok: true });
    expect(inspectSource('image/png', png(8000, 5001))).toEqual({ ok: false, code: 'image_too_large' });
    expect(inspectSource('image/png', png(0xffffffff, 0xffffffff))).toEqual({ ok: false, code: 'image_too_large' });
    expect(inspectSource('image/jpeg', jpeg(65535, 65535))).toEqual({ ok: false, code: 'image_too_large' });
  });
});

describe('browser file type', () => {
  const file = (name: string, type: string) => new File(['x'], name, { type });
  it('uses the reported type, or the extension when the browser reports none', () => {
    expect(sourceTypeOf(file('a.pdf', 'application/pdf'))).toBe('application/pdf');
    expect(sourceTypeOf(file('scan.JPG', ''))).toBe('image/jpeg');
    expect(sourceTypeOf(file('a.png', 'text/html'))).toBeNull();
    expect(sourceTypeOf(file('a.csv', ''))).toBeNull();
  });
});

describe('job progress', () => {
  it('explains every job state without suggesting the proposal is final', () => {
    const states = ['awaiting_scan', 'queued', 'extracting', 'needs_review', 'failed', 'quota_blocked'] as const;
    const source = { mediaType: 'application/pdf' as const, bytes: 1, sha256: '0'.repeat(64), scan: 'clean' as const, jobId: 'j' };
    const labels = states.map(job => jobLabel({ ...source, job }));
    expect(new Set(labels).size).toBe(states.length);
    expect(jobLabel({ ...source, job: 'needs_review' })).toMatch(/Check every proposed value/);
    expect(jobLabel({ ...source, job: 'failed' })).toMatch(/Type the invoice in/);
    expect(jobLabel({ ...source, job: 'quota_blocked' })).toMatch(/reading limit.*Type the invoice in/);
    expect(jobLabel({ ...source, job: 'failed', jobError: 'unsupported_document' })).toMatch(/password-protected, over 10 pages.*Type the invoice in/);
  });

  it('says when the virus scan blocked a file or could not check it', () => {
    const source = { mediaType: 'application/pdf' as const, bytes: 1, sha256: '0'.repeat(64), jobId: 'j', job: 'failed' as const };
    expect(jobLabel({ ...source, scan: 'infected' })).toMatch(/virus scan flagged this file, so it will never be opened/);
    expect(jobLabel({ ...source, scan: 'failed' })).toMatch(/could not check this file.*Type the invoice in/);
    expect(jobLabel({ ...source, scan: 'pending', job: 'awaiting_scan' })).toMatch(/Waiting for a virus scan/);
  });

  it('says when the file was deleted after the retention period, whatever happened before', () => {
    const source = { mediaType: 'application/pdf' as const, bytes: 1, sha256: '0'.repeat(64), jobId: 'j', scan: 'clean' as const, expired: true };
    for (const job of ['needs_review', 'failed'] as const) {
      expect(jobLabel({ ...source, job })).toMatch(/file was deleted after the retention period.*typed in or approved stays/);
    }
  });
});
