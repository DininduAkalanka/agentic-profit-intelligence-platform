import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Clamd, clamdFromEnv } from '../src/scans/clamd.js';
import { scanSettingsFromEnv } from '../src/scans/scanner.js';
import { fakeClamd, freshVersion, type FakeClamd } from '../../../tests/fixtures/fake-clamd.js';

let fake: FakeClamd;
let clamd: Clamd;
beforeAll(async () => { fake = await fakeClamd(); clamd = new Clamd('127.0.0.1', fake.port, 500); });
beforeEach(() => { fake.version = freshVersion(); fake.verdict = () => 'stream: OK'; fake.scanned = []; });
afterAll(() => fake.close());

describe('clamd client', () => {
  it('reads the engine, signature version and publication time', async () => {
    fake.version = 'ClamAV 1.5.5/27850/Sun Dec  7 08:26:02 2026';
    expect(await clamd.signatures()).toEqual({ engine: 'ClamAV 1.5.5/27850', version: 27850, publishedAt: new Date('2026-12-07T08:26:02Z') });
    fake.version = 'ClamAV 1.5.5';
    await expect(clamd.signatures()).rejects.toThrow();
  });

  it('streams the whole file in chunks and maps each reply to a verdict', async () => {
    const bytes = Buffer.alloc(200_000, 7);
    expect(await clamd.scan(bytes, 'ClamAV 1.5.5/27850')).toEqual({ verdict: 'clean', engine: 'ClamAV 1.5.5/27850' });
    expect(fake.scanned[0]).toEqual(bytes);
    fake.verdict = () => 'stream: Win.Test.EICAR_HDB-1 FOUND';
    expect(await clamd.scan(bytes, 'e')).toEqual({ verdict: 'infected', engine: 'e', signature: 'Win.Test.EICAR_HDB-1' });
    fake.verdict = () => 'INSTREAM size limit exceeded. ERROR';
    expect(await clamd.scan(bytes, 'e')).toEqual({ verdict: 'error', reason: 'too_large' });
  });

  // Anything that is not exactly 'OK' is never treated as clean.
  it.each([['stream: ok'], ['stream: OK '], ['stream:  FOUND'], ['Can\'t allocate memory ERROR'], [''], ['stream: ' + 'x'.repeat(1200) + ' FOUND']])(
    'treats %j as an error', async reply => {
      fake.verdict = () => reply;
      const result = await clamd.scan(Buffer.from('x'), 'e');
      expect(result.verdict).toBe('error');
    });

  it('gives up on a daemon that hangs or is not there', async () => {
    fake.verdict = () => 'hang';
    expect(await clamd.scan(Buffer.from('x'), 'e')).toEqual({ verdict: 'error', reason: 'unreachable' });
    const missing = new Clamd('127.0.0.1', 1, 500);
    expect(await missing.scan(Buffer.from('x'), 'e')).toEqual({ verdict: 'error', reason: 'unreachable' });
    await expect(missing.signatures()).rejects.toThrow();
  });

  it('is off unless configured, and refuses malformed settings', () => {
    expect(clamdFromEnv({})).toBeNull();
    expect(clamdFromEnv({ CLAMD_ADDRESS: 'clamav:3310' })).toBeInstanceOf(Clamd);
    for (const address of ['clamav', 'clamav:0', 'clamav:70000', 'http://clamav:3310', 'a b:1']) {
      expect(() => clamdFromEnv({ CLAMD_ADDRESS: address })).toThrow();
    }
    expect(scanSettingsFromEnv({}, null)).toBeNull();
    expect(scanSettingsFromEnv({}, clamd)?.maxSignatureAgeHours).toBe(72);
    expect(() => scanSettingsFromEnv({ SCAN_MAX_SIGNATURE_AGE_HOURS: '0' }, clamd)).toThrow();
    expect(() => scanSettingsFromEnv({ SCAN_MAX_SIGNATURE_AGE_HOURS: '1.5' }, clamd)).toThrow();
  });
});
