import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

const api = fileURLToPath(new URL('../', import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));
const dockerDir = fileURLToPath(new URL('../../../infrastructure/docker/', import.meta.url));
const name = 'profitguard-test-' + randomUUID();
const password = () => randomBytes(32).toString('hex');
const adminPass = password(), ownerPass = password(), runtimePass = password();
const docker = (args, env = process.env) => execFileSync('docker', args, { env, encoding: 'utf8', windowsHide: true }).trim();
const localCli = (path, args, cwd, env) =>
  execFileSync(process.execPath, [path, ...args], { cwd, env, stdio: 'inherit', windowsHide: true });
let containerId;
try {
  const endpoint = process.env.DOCKER_CONTEXT || !process.env.DOCKER_HOST
    ? docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']) : process.env.DOCKER_HOST;
  if (!endpoint.startsWith('unix:///') && !endpoint.startsWith('npipe:////./pipe/')) throw new Error('Local Docker socket required');
  const image = process.env.PROFITGUARD_TEST_DB_IMAGE_ID ??
    docker(['build', '--quiet', '--file', fileURLToPath(new URL('../../../infrastructure/docker/database.Dockerfile', import.meta.url)), dockerDir]);
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Expected a local PostgreSQL image ID');
  containerId = docker(['run','--pull=never','--detach','--name',name,'--label','profitguard.purpose=t03-test',
    '--user','postgres','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges',
    '--tmpfs','/var/lib/postgresql/data:rw,uid=70,gid=70,mode=0700',
    '--tmpfs','/var/run/postgresql:rw,uid=70,gid=70','--tmpfs','/tmp',
    '--publish','127.0.0.1::5432','-e','POSTGRES_PASSWORD','-e','POSTGRES_DB=profitguard',
    '-e','POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256', image],
    { ...process.env, POSTGRES_PASSWORD: adminPass });
  const binding = /^127\.0\.0\.1:(\d+)$/.exec(docker(['port',containerId,'5432/tcp']));
  if (!binding) throw new Error('Expected an ephemeral loopback PostgreSQL port');
  const url = (user, secret) => 'postgresql://' + user + ':' + secret + '@127.0.0.1:' + binding[1] + '/profitguard';
  const admin = new pg.Pool({ connectionString: url('postgres', adminPass), connectionTimeoutMillis: 1200 });
  try {
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try { await admin.query('SELECT 1'); ready = true; break; } catch { await delay(300); }
    }
    if (!ready) throw new Error('Disposable PostgreSQL did not become ready');
    await admin.query(readFileSync(new URL('bootstrap.sql', import.meta.url), 'utf8'));
    const comment = await admin.query("SELECT format('COMMENT ON DATABASE profitguard IS %L', $1::text) AS ddl", [name]);
    await admin.query(comment.rows[0].ddl);
    for (const [role, secret] of [['profitguard_owner',ownerPass], ['profitguard_app',runtimePass]]) {
      const { rows } = await admin.query("SELECT format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS ddl", [role, secret]);
      await admin.query(rows[0].ddl);
    }
  } finally { await admin.end(); }
  const ownerUrl = url('profitguard_owner', ownerPass), runtimeUrl = url('profitguard_app', runtimePass);
  const prisma = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
  const env = { ...process.env, MIGRATION_DATABASE_URL_FILE: '', MIGRATION_DATABASE_URL: ownerUrl, CHECKPOINT_DISABLE: '1' };
  localCli(prisma, ['generate'], api, env);
  for (let pass = 0; pass < 2; pass++) localCli(prisma, ['migrate','deploy'], api, env);
  const vitest = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));
  localCli(vitest, ['run','--config','vitest.integration.config.ts'], root,
    { ...process.env, T03_TEST_RUN_ID: name, T03_TEST_DATABASE_URL: runtimeUrl, T03_FIXTURE_OWNER_URL: ownerUrl });
  // Back up this database, now full of synthetic records, and restore it into a second disposable one.
  const { runBackup } = await import('./test-backup.ts');
  await runBackup(image, containerId);
  if (process.argv.includes('--browser')) {
    const { runBrowser } = await import('./test-browser.mjs');
    await runBrowser(root, runtimeUrl, name);
  }
} catch (error) {
  // An embedded web framework can install an uncaught-exception handler.
  process.exitCode = 1;
  throw error;
} finally {
  if (containerId) {
    try {
      if (!/^[a-f0-9]{64}$/.test(containerId) ||
          docker(['inspect','--format','{{index .Config.Labels "profitguard.purpose"}}',containerId]) !== 't03-test') {
        process.exitCode = 1;
        process.stderr.write('Unable to confirm ownership of the disposable database for cleanup.\n');
      } else {
        docker(['rm','--force','--volumes',containerId]);
      }
    } catch {
      process.exitCode = 1;
      process.stderr.write('Unable to remove the disposable database container ' + name + '.\n');
    }
  }
}
