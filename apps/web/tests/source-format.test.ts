import { describe, expect, it } from 'vitest';
import type { Source } from '../app/invoices/api';
import { checkDelay, waitingForFile } from '../app/invoices/source-format';

const source = (change: Partial<Source>): Source => ({
  mediaType: 'application/pdf', bytes: 1024, sha256: 'ab'.repeat(32), scan: 'pending', jobId: 'job', job: 'awaiting_scan', ...change,
});

describe('waitingForFile', () => {
  it('waits while the file is being scanned, queued or read', () => {
    expect(waitingForFile(source({}))).toBe(true);
    expect(waitingForFile(source({ scan: 'clean', job: 'queued' }))).toBe(true);
    expect(waitingForFile(source({ scan: 'clean', job: 'extracting' }))).toBe(true);
  });

  it('stops once nothing more will happen without a person', () => {
    expect(waitingForFile(source({ scan: 'clean', job: 'needs_review' }))).toBe(false);
    expect(waitingForFile(source({ scan: 'clean', job: 'failed' }))).toBe(false);
    expect(waitingForFile(source({ scan: 'clean', job: 'quota_blocked' }))).toBe(false);
    expect(waitingForFile(source({ scan: 'infected' }))).toBe(false);
    expect(waitingForFile(source({ scan: 'failed' }))).toBe(false);
    expect(waitingForFile(source({ expired: true }))).toBe(false);
    expect(waitingForFile(undefined)).toBe(false);
  });
});

describe('checkDelay', () => {
  it('checks soon after an upload, then less often, never more than every 30 seconds', () => {
    expect([0, 1, 2, 3, 4, 5, 50].map(checkDelay)).toEqual([2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000]);
  });
});
