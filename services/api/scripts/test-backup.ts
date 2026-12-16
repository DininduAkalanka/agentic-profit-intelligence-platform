import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { checkFiles, checkTenants, dockerText, dumpDatabase, fingerprint, listFiles, packFiles, restoreDatabase, seal, sql, unpackFiles, unseal } from './backup.ts';

// Only test-db.mjs supplies the disposable source database. Everything created here is removed again.
export async function runBackup(image: string, source: string) {
  const name = 'profitguard-test-backup-' + randomBytes(6).toString('hex');
  const volumes = [name + '-from', name + '-to'] as const;
  const folder = await mkdtemp(join(tmpdir(), 'profitguard-backup-'));
  const key = randomBytes(32), label = name + '/database';
  // A volume starts with the owner and permissions of the folder it covers; here they are set by hand.
  const inVolume = (volume: string, user: string, command: string) => dockerText(['run', '--rm', '--pull=never', '--network', 'none', '--user', user,
    '--volume', volume + ':/sources', '--entrypoint', 'sh', image, '-c', 'set -e; cd /sources; ' + command]);
  let copy = '';
  try {
    const dump = dumpDatabase(source);
    await seal(dump.output, join(folder, 'database'), key, label, dump.finished);
    const saved = dump.fingerprint();
    assert.ok(saved.some(line => /^table public\.manual_documents [1-9]/.test(line)), 'the source holds invoices');
    assert.ok(saved.some(line => /^rules policy [1-9]/.test(line)), 'the source holds tenant policies');

    copy = await dockerText(['run', '--pull=never', '--detach', '--name', name, '--label', 'profitguard.purpose=t11-test', '--user', 'postgres',
      '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--tmpfs', '/var/lib/postgresql/data:rw,uid=70,gid=70,mode=0700', '--tmpfs', '/var/run/postgresql:rw,uid=70,gid=70', '--tmpfs', '/tmp',
      '--volume', fileURLToPath(new URL('bootstrap.sql', import.meta.url)) + ':/docker-entrypoint-initdb.d/10-roles.sql:ro',
      '-e', 'POSTGRES_PASSWORD=' + randomBytes(32).toString('hex'), '-e', 'POSTGRES_DB=profitguard', image]);
    // PostgreSQL listens on TCP only after its first start, with the roles, has finished.
    for (let i = 0; ; i++) {
      try { await dockerText(['exec', copy, 'pg_isready', '-h', '127.0.0.1', '-d', 'profitguard']); break; }
      catch (error) { if (i === 60) throw error; await delay(500); }
    }
    const from = (stream: NodeJS.WritableStream, secret = key) => unseal(join(folder, 'database'), secret, label, stream as never);
    await assert.rejects(restoreDatabase(copy, stream => from(stream, randomBytes(32))), /damaged, was changed, or belongs/);
    await restoreDatabase(copy, from);
    assert.deepEqual(await fingerprint(copy), saved, 'the restored database is identical');
    assert.ok(await checkTenants(copy) > 1, 'several workspaces were checked');
    assert.deepEqual((await listFiles(copy)).sort(), dump.files().sort());
    await assert.rejects(restoreDatabase(copy, from), /not empty/);
    await assert.rejects(restoreDatabase(source, from), /not empty/);

    // Files: one complete invoice and one half-written upload that must be left behind.
    for (const volume of volumes) await inVolume(volume, '0:0', 'chown 65532:65532 . && chmod 700 .');
    const row = (await sql(copy, 'SELECT tenant_id, storage_key FROM public.source_files LIMIT 1;')).split('|') as [string, string];
    await inVolume(volumes[0], '65532:65532', `umask 077; mkdir -p objects/${row[0]} staging; printf invoice > objects/${row[0]}/${row[1]}; printf half > staging/part`);
    const pack = packFiles(image, volumes[0]);
    await seal(pack.output, join(folder, 'files'), key, name + '/files', pack.finished);
    const files = (stream: NodeJS.WritableStream) => unseal(join(folder, 'files'), key, name + '/files', stream as never);
    await unpackFiles(image, volumes[1], files);
    await assert.rejects(unpackFiles(image, volumes[1], files), /not empty/);
    assert.equal(await inVolume(volumes[1], '65532:65532', 'find . -type f -exec stat -c "%n %a %u" {} +'), `./objects/${row[0]}/${row[1]} 600 65532`);

    // The checks must notice a difference. This damages only the disposable copy.
    const before = await checkFiles(await listFiles(copy), image, volumes[1]);
    assert.ok(before.wanted > 0 && before.damaged === before.wanted, 'files with other content count as damaged');
    await sql(copy, `SET session_replication_role = replica; UPDATE public.source_files SET sha256 = '${createHash('sha256').update('invoice').digest('hex')}'
      WHERE storage_key = '${row[1]}';`);
    assert.equal((await checkFiles(await listFiles(copy), image, volumes[1])).damaged, before.damaged - 1);
    const changed = await fingerprint(copy);
    assert.deepEqual(changed.filter(line => !saved.includes(line)).map(line => line.split(' ')[1]), ['public.source_files']);
    await sql(copy, 'CREATE POLICY leak ON public.manual_documents FOR SELECT TO profitguard_app USING (true);');
    assert.deepEqual((await fingerprint(copy)).filter(line => !changed.includes(line)).map(line => line.split(' ')[1]), ['policy']);
    await assert.rejects(checkTenants(copy), /rows are visible without an identity/);
    process.stdout.write('Backup and restore: the copy is identical, and damaged or foreign data is refused\n');
  } finally {
    if (copy) await dockerText(['rm', '--force', '--volumes', copy]);
    for (const volume of volumes) await dockerText(['volume', 'rm', '--force', volume]);
    await rm(folder, { recursive: true, force: true });
  }
}
