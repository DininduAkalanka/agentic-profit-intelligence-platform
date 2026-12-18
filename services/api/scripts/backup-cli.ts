import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, existsSync, chmodSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkFiles, checkTenants, docker, dockerText, dumpDatabase, fingerprint, listFiles, packFiles, restoreDatabase, seal, unpackFiles, unseal, verify,
  type Part } from './backup.ts';

// RESTORE-01 (docs/10, docs/15): `pnpm backup drill` restores into a throwaway copy and checks every table, rule,
// file and tenant boundary. It needs the full Docker stack, so it runs by hand rather than in CI.
// pnpm backup create | restore <folder> --project <new name> | drill
const root = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_PROJECT = 'profitguard-t01';
type Manifest = { format: 1; id: string; createdAt: string; fingerprint: string[]; files: { wanted: number; damaged: number }; database: Part; sources: Part };

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  project: { type: 'string' }, output: { type: 'string', default: join(root, '.tools/backups') }, key: { type: 'string', default: join(root, '.tools/t03-local/backup-key') } } });
const say = (text: string) => process.stdout.write(text + '\n');
const compose = (project: string) => ['compose', '--project-directory', root, '-p', project, '-f', join(root, 'compose.yaml'), '-f', join(root, 'compose.tenancy.yaml')];

function readKey() {
  if (!existsSync(values.key)) throw new Error('No backup key at ' + values.key + '. Run: pnpm db:local:init');
  const text = readFileSync(values.key, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(text)) throw new Error('The backup key must be 64 hexadecimal characters');
  return Buffer.from(text, 'hex');
}

function projectName(name: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,50}$/.test(name)) throw new Error('A project name has lower-case letters, digits, - and _');
  return name;
}

async function target(project: string) {
  const container = await dockerText([...compose(project), 'ps', '-q', 'database']);
  if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('The database of project ' + project + ' is not running');
  return { container, image: await dockerText(['inspect', '--format', '{{.Image}}', container]), volume: project + '_source-files' };
}

async function create(project: string, key: Buffer) {
  const started = Date.now();
  const { container, image, volume } = await target(project);
  // Docker would silently create a missing volume, and the backup would hold no files.
  await dockerText(['volume', 'inspect', volume]);
  const id = new Date().toISOString().replace(/[-:]|\.\d+/g, '') + '-' + randomBytes(4).toString('hex');
  const folder = join(resolve(values.output), id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(folder, 0o700);
  try {
    // The database first: a file is stored before its row, so every file this snapshot names is there to pack.
    const dump = dumpDatabase(container);
    const database = await seal(dump.output, join(folder, 'database'), key, id + '/database', dump.finished);
    const pack = packFiles(image, volume);
    const sources = await seal(pack.output, join(folder, 'files'), key, id + '/files', pack.finished);
    const files = await checkFiles(dump.files(), image, volume);
    const manifest: Manifest = { format: 1, id, createdAt: new Date().toISOString(), fingerprint: dump.fingerprint(), files, database, sources };
    if (!manifest.fingerprint.some(line => line.startsWith('rules policy '))) throw new Error('The backup has no fingerprint');
    await seal(Readable.from([JSON.stringify(manifest)]), join(folder, 'manifest'), key, id + '/manifest');
    // Read everything back from disk before calling it a backup.
    for (const part of ['database', 'files', 'manifest']) await verify(join(folder, part), key, id + '/' + part);
    say('Backup ' + folder);
    say('  ' + (database.bytes + sources.bytes) + ' bytes, ' + files.wanted + ' invoice files, ' + ((Date.now() - started) / 1000).toFixed(1) + ' s');
    if (files.damaged) {
      process.exitCode = 1;
      say('  WARNING: ' + files.damaged + ' invoice files were already missing or damaged. The backup holds the rest.');
    }
    return folder;
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

async function readManifest(folder: string, key: Buffer): Promise<Manifest> {
  const id = basename(folder), chunks: Buffer[] = [];
  if (readdirSync(folder).sort().join() !== 'database,files,manifest') throw new Error('Not a backup folder: ' + folder);
  await unseal(join(folder, 'manifest'), key, id + '/manifest', new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); } }));
  const manifest = JSON.parse(Buffer.concat(chunks).toString()) as Manifest;
  if (manifest.format !== 1 || manifest.id !== id) throw new Error('Unknown backup format');
  return manifest;
}

async function requireNew(project: string) {
  const label = 'label=com.docker.compose.project=' + project;
  const used = await Promise.all([['ps', '-aq'], ['volume', 'ls', '-q'], ['network', 'ls', '-q']].map(list => dockerText([...list, '--filter', label])));
  if (project === DEFAULT_PROJECT || used.some(Boolean)) throw new Error('Refusing to restore: project ' + project + ' is already in use. Choose a new name; a restore never replaces data');
}

async function restore(folder: string, project: string, key: Buffer) {
  const started = Date.now();
  const manifest = await readManifest(folder, key);
  for (const part of ['database', 'files']) await verify(join(folder, part), key, manifest.id + '/' + part);
  const step = async (args: string[]) => { const run = docker([...compose(project), ...args]); run.input.end(); run.output.resume(); await run.finished; };
  await step(['up', '--build', '--detach', '--wait', 'database']);
  // Creating the API container, without starting it, gives the file store its owner and permissions.
  await step(['up', '--build', '--no-deps', '--no-start', 'api']);
  const { container, image, volume } = await target(project);
  await restoreDatabase(container, stream => unseal(join(folder, 'database'), key, manifest.id + '/database', stream));
  if (manifest.sources.bytes) await unpackFiles(image, volume, stream => unseal(join(folder, 'files'), key, manifest.id + '/files', stream));

  const now = await fingerprint(container), expected = new Set(manifest.fingerprint);
  const different = [...now.filter(line => !expected.has(line)), ...manifest.fingerprint.filter(line => !now.includes(line))];
  if (different.length) throw new Error('The restored database differs from the backup:\n' + different.join('\n'));
  const files = await checkFiles(await listFiles(container), image, volume);
  if (files.wanted !== manifest.files.wanted || files.damaged > manifest.files.damaged) throw new Error(files.damaged + ' restored invoice files are missing or damaged');
  const tenants = await checkTenants(container);
  const rows = now.filter(line => line.startsWith('table ')).reduce((sum, line) => sum + Number(line.split(' ')[2]), 0);
  say('Restored into project ' + project + ' in ' + ((Date.now() - started) / 1000).toFixed(1) + ' s');
  say('  ' + rows + ' rows and all security rules are identical, ' + (files.wanted - files.damaged) + ' invoice files match, ' + tenants + ' workspaces are isolated');
}

async function main() {
  const [command, folder, ...extra] = positionals;
  if (extra.length) throw new Error('Too many arguments');
  const key = readKey();
  if (command === 'create' && !folder) return void await create(projectName(values.project ?? DEFAULT_PROJECT), key);
  if (command === 'restore' && folder && values.project) {
    const project = projectName(values.project);
    await requireNew(project);
    try {
      return await restore(resolve(folder), project, key);
    } catch (error) {
      throw new Error('Do not use project ' + project + ': its restore did not finish.', { cause: error });
    }
  }
  if (command === 'drill' && !folder) {
    const backup = await create(projectName(values.project ?? DEFAULT_PROJECT), key);
    const project = 'profitguard-drill-' + randomBytes(4).toString('hex');
    await requireNew(project);
    try {
      await restore(backup, project, key);
    } finally {
      // Only the copy made above, by its random name. The backup stays.
      await dockerText([...compose(project), 'down', '--volumes', '--rmi', 'local']);
      say('Removed the copy ' + project);
    }
    return;
  }
  throw new Error('Usage: pnpm backup create [--project name] | restore <folder> --project <new name> | drill [--project name]');
}

main().catch((error: unknown) => {
  process.exitCode = 1;
  for (let cause: unknown = error; cause; cause = cause instanceof Error ? cause.cause : undefined) {
    process.stderr.write((cause instanceof Error ? cause.message : String(cause)) + '\n');
  }
});
