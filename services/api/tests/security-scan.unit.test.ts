import { describe, expect, it } from 'vitest';
import { assess, type TrivyReport } from '../scripts/scan-policy.ts';

const vulnerability = (id: string, severity: string, fixed?: string) =>
  ({ VulnerabilityID: id, PkgName: 'libssl3t64', InstalledVersion: '3.5.1-1', Severity: severity, ...(fixed ? { FixedVersion: fixed, Status: 'fixed' } : { Status: 'affected' }) });

describe('scan policy', () => {
  it('passes a clean report', () => {
    expect(assess({ Results: [{ Target: 'debian 13', Vulnerabilities: [] }] })).toEqual({ blocking: [], unfixed: [], counts: {} });
  });

  it('blocks high and critical findings that have a fix, and only lists those without one', () => {
    const report: TrivyReport = { Results: [{ Target: 'debian 13', Vulnerabilities: [
      vulnerability('CVE-1', 'HIGH', '3.5.2-1'), vulnerability('CVE-2', 'CRITICAL', '3.5.2-1'), vulnerability('CVE-3', 'HIGH'),
      vulnerability('CVE-4', 'MEDIUM', '3.5.2-1'), vulnerability('CVE-5', 'LOW'),
    ] }] };
    const result = assess(report);
    expect(result.blocking).toEqual(['CRITICAL CVE-2 libssl3t64 3.5.1-1 -> 3.5.2-1 (debian 13)', 'HIGH CVE-1 libssl3t64 3.5.1-1 -> 3.5.2-1 (debian 13)']);
    expect(result.unfixed).toEqual(['HIGH CVE-3 libssl3t64 3.5.1-1, no fix yet (debian 13)']);
    expect(result.counts).toEqual({ CRITICAL: 1, HIGH: 2, MEDIUM: 1, LOW: 1 });
  });

  it('blocks every detected secret, whatever its severity, without printing it', () => {
    const result = assess({ Results: [{ Target: 'compose.yaml', Secrets: [{ RuleID: 'generic-api-key', Severity: 'LOW', StartLine: 4, Match: 'key=abc123' }] }] });
    expect(result.blocking).toEqual(['SECRET generic-api-key at compose.yaml:4']);
    expect(JSON.stringify(result)).not.toContain('abc123');
  });

  it('blocks failed high configuration checks and ignores passed or low ones', () => {
    const result = assess({ Results: [{ Target: 'Dockerfile', Misconfigurations: [
      { ID: 'DS-0002', Severity: 'HIGH', Status: 'FAIL', Title: 'Image runs as root' },
      { ID: 'DS-0026', Severity: 'LOW', Status: 'FAIL', Title: 'No healthcheck' },
      { ID: 'DS-0001', Severity: 'HIGH', Status: 'PASS', Title: 'Pinned' },
    ] }] });
    expect(result.blocking).toEqual(['HIGH DS-0002 Image runs as root (Dockerfile)']);
  });

  it('treats a report without results as clean, and an unknown severity as reported but not blocking', () => {
    expect(assess({}).blocking).toEqual([]);
    expect(assess({ Results: [{ Target: 'x', Vulnerabilities: [vulnerability('CVE-9', 'UNKNOWN', '1')] }] })).toEqual({ blocking: [], unfixed: [], counts: { UNKNOWN: 1 } });
  });
});
