import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The P0 acceptance tests (docs/10) and where each one is proven. A label next to the test keeps the link; this
// check fails if a test is moved, renamed away or deleted. RESTORE-01 is the only one not run by CI: it needs the
// full Docker stack, so it is the `pnpm backup drill` command, run by hand and recorded with its result.
const ACCEPTANCE: Record<string, { file: string; ci: boolean }> = {
  'FIN-01': { file: 'tests/unit/finance.test.ts', ci: true },
  'FIN-02': { file: 'tests/unit/finance.test.ts', ci: true },
  'FIN-03': { file: 'tests/unit/finance.test.ts', ci: true },
  'FIN-04': { file: 'tests/unit/finance.test.ts', ci: true },
  'FIN-05': { file: 'tests/unit/finance.test.ts', ci: true },
  'SEC-01': { file: 'services/api/tests/tenancy.integration.test.ts', ci: true },
  'SEC-02': { file: 'services/api/tests/manual-invoices.integration.test.ts', ci: true },
  'SEC-03': { file: 'services/intelligence/tests/test_rules.py', ci: true },
  'AI-01': { file: 'services/intelligence/tests/test_rules.py', ci: true },
  'AI-02': { file: 'services/api/tests/jobs.integration.test.ts', ci: true },
  'JOB-01': { file: 'services/api/tests/source-intake.integration.test.ts', ci: true },
  'JOB-02': { file: 'services/api/tests/jobs.integration.test.ts', ci: true },
  'REV-01': { file: 'services/api/tests/manual-invoices.integration.test.ts', ci: true },
  'QUOTA-01': { file: 'services/api/tests/quota.integration.test.ts', ci: true },
  'CSV-01': { file: 'tests/unit/invoice-csv.test.ts', ci: true },
  'DELETE-01': { file: 'services/api/tests/deletion.integration.test.ts', ci: true },
  'RESTORE-01': { file: 'services/api/scripts/backup-cli.ts', ci: false },
};

describe('P0 acceptance coverage', () => {
  it.each(Object.entries(ACCEPTANCE))('%s is labelled where it is proven', (id, { file }) => {
    expect(readFileSync(new URL('../../' + file, import.meta.url), 'utf8')).toMatch(new RegExp('\\b' + id + '\\b'));
  });

  it('runs every acceptance test in CI except the restore drill', () => {
    expect(Object.entries(ACCEPTANCE).filter(([, entry]) => !entry.ci).map(([id]) => id)).toEqual(['RESTORE-01']);
  });
});
