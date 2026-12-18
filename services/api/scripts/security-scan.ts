import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dockerText } from './backup.ts';
import { assess, type TrivyReport } from './scan-policy.ts';

// pnpm scan: builds every image of the stack and scans it, plus the source tree, with a pinned Trivy (docs/09, docs/11).
// Fails when the policy in scan-policy.ts finds a blocking problem. Full reports stay in the output folder.
const TRIVY = 'aquasec/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb';
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const { values } = parseArgs({ options: {
  output: { type: 'string', default: join(root, '.tools/scans/latest') },
  cache: { type: 'string', default: join(root, '.tools/trivy-cache') },
  only: { type: 'string', default: 'source,api,web,migrate,ingress,database,worker' },
} });
const output = resolve(values.output), cache = resolve(values.cache);
const images: Record<string, string[]> = {
  api: ['--target', 'api', '-f', 'infrastructure/docker/Dockerfile', '.'],
  web: ['--target', 'web', '-f', 'infrastructure/docker/Dockerfile', '.'],
  migrate: ['--target', 'migrate', '-f', 'infrastructure/docker/Dockerfile', '.'],
  ingress: ['--target', 'ingress', '-f', 'infrastructure/docker/Dockerfile', '.'],
  database: ['-f', 'infrastructure/docker/database.Dockerfile', 'infrastructure/docker'],
  worker: ['--target', 'worker', 'services/intelligence'],
};
const wanted = values.only.split(',').filter(Boolean);
for (const name of wanted) if (name !== 'source' && !images[name]) throw new Error('Unknown scan target ' + name);

// Trivy runs in its own container: reports and image files go through the output folder, the repository is read-only.
const trivy = (args: string[], mounts: string[] = []) => dockerText(['run', '--rm', '-v', cache + ':/cache', '-v', output + ':/out',
  ...mounts.flatMap(mount => ['-v', mount]), TRIVY, '--cache-dir', '/cache', '--quiet', '--timeout', '20m', ...args]);

async function scan(name: string) {
  const report = '/out/' + name + '.json';
  if (name === 'source') {
    // Lock files, secrets and Docker and Compose settings. Dependencies, build output and local tools are left out.
    await trivy(['fs', '--skip-db-update', '--scanners', 'vuln,secret,misconfig', '--include-dev-deps', '--format', 'json', '--output', report,
      '--skip-dirs', '/src/node_modules,/src/.tools,/src/.git,/src/apps/web/.next,/src/services/api/src/generated,/src/services/api/dist',
      '/src'], [root + ':/src:ro']);
  } else {
    const tag = 'profitguard-scan/' + name + ':latest';
    await dockerText(['build', '--quiet', '--tag', tag, ...images[name]!.slice(0, -1), join(root, images[name]!.at(-1)!)]);
    await dockerText(['save', '--output', join(output, name + '.tar'), tag]);
    try {
      await trivy(['image', '--skip-db-update', '--offline-scan', '--scanners', 'vuln', '--format', 'json', '--output', report, '--input', '/out/' + name + '.tar']);
    } finally {
      rmSync(join(output, name + '.tar'), { force: true });
    }
  }
  return assess(JSON.parse(readFileSync(join(output, name + '.json'), 'utf8')) as TrivyReport);
}

async function main() {
  mkdirSync(output, { recursive: true });
  mkdirSync(cache, { recursive: true });
  process.stdout.write('Updating the advisory database\n');
  await trivy(['image', '--download-db-only']);
  let blocked = 0;
  for (const name of wanted) {
    process.stdout.write('\nScanning ' + name + '\n');
    const result = await scan(name);
    process.stdout.write('  findings: ' + (JSON.stringify(result.counts) === '{}' ? 'none' : JSON.stringify(result.counts)) + '\n');
    for (const line of result.blocking) process.stdout.write('  BLOCKING ' + line + '\n');
    if (result.unfixed.length) process.stdout.write('  ' + result.unfixed.length + ' high or critical without a fix yet (listed in ' + name + '.json)\n');
    blocked += result.blocking.length;
  }
  process.stdout.write('\nReports in ' + output + '\n' + (blocked ? blocked + ' blocking findings\n' : 'No blocking findings\n'));
  if (blocked) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.exitCode = 1;
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
});
