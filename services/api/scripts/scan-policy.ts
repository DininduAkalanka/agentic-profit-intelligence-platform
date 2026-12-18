// Decides whether a Trivy report blocks a change (docs/09 supply chain, docs/11 PR gates).
// Blocks: high or critical package findings that have a fix, every detected secret, and failed high or critical
// configuration checks. Findings without a fix are listed for review, because there is nothing to apply yet.
// Secret values are never copied into the result, only the rule and location.
type Vulnerability = { VulnerabilityID: string; PkgName: string; InstalledVersion: string; FixedVersion?: string; Severity: string; Status?: string };
type Secret = { RuleID: string; Severity: string; StartLine?: number; Match?: string };
type Misconfiguration = { ID: string; Severity: string; Status: string; Title: string };
export type TrivyReport = { Results?: { Target: string; Vulnerabilities?: Vulnerability[] | null; Secrets?: Secret[] | null; Misconfigurations?: Misconfiguration[] | null }[] | null };

const serious = new Set(['CRITICAL', 'HIGH']);
const order = (line: string) => (line.startsWith('CRITICAL') ? 0 : 1);

export function assess(report: TrivyReport) {
  const blocking: string[] = [], unfixed: string[] = [], counts: Record<string, number> = {};
  for (const { Target: target, Vulnerabilities, Secrets, Misconfigurations } of report.Results ?? []) {
    for (const v of Vulnerabilities ?? []) {
      counts[v.Severity] = (counts[v.Severity] ?? 0) + 1;
      if (!serious.has(v.Severity)) continue;
      if (v.FixedVersion) blocking.push(`${v.Severity} ${v.VulnerabilityID} ${v.PkgName} ${v.InstalledVersion} -> ${v.FixedVersion} (${target})`);
      else unfixed.push(`${v.Severity} ${v.VulnerabilityID} ${v.PkgName} ${v.InstalledVersion}, no fix yet (${target})`);
    }
    for (const s of Secrets ?? []) blocking.push(`SECRET ${s.RuleID} at ${target}${s.StartLine ? ':' + String(s.StartLine) : ''}`);
    for (const m of Misconfigurations ?? []) {
      if (m.Status === 'FAIL' && serious.has(m.Severity)) blocking.push(`${m.Severity} ${m.ID} ${m.Title} (${target})`);
    }
  }
  blocking.sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  unfixed.sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  return { blocking, unfixed, counts };
}
