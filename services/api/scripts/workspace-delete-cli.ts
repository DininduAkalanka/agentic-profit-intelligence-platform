import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dockerText, sql } from './backup.ts';
import { LIST_SCRIPT, pendingScript, purgeScript, removeFilesCommand, workspaceId } from './workspace-deletion.ts';

// pnpm workspace:delete list | run <workspace id>   [--project <compose project>]
// The operator's half of deleting a workspace: its owner asked in the app, which locked it; this removes its files and rows.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const { positionals, values } = parseArgs({ allowPositionals: true, options: { project: { type: 'string', default: 'profitguard-t01' } } });
const say = (text: string) => process.stdout.write(text + '\n');
const compose = (project: string) => ['compose', '--project-directory', root, '-p', project, '-f', join(root, 'compose.yaml'), '-f', join(root, 'compose.tenancy.yaml')];

async function target(project: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,50}$/.test(project)) throw new Error('A project name has lower-case letters, digits, - and _');
  const container = await dockerText([...compose(project), 'ps', '-q', 'database']);
  if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('The database of project ' + project + ' is not running');
  const volume = project + '_source-files';
  // Docker would quietly create a missing volume, and report nothing removed.
  await dockerText(['volume', 'inspect', volume]);
  return { container, image: await dockerText(['inspect', '--format', '{{.Image}}', container]), volume };
}

async function run(text: string, project: string) {
  const id = workspaceId(text);
  const { container, image, volume } = await target(project);
  if (await sql(container, pendingScript(id)) !== '1') throw new Error('Workspace ' + id + ' has no pending deletion request');
  // Files first: if this stops halfway, the rows and the request are still there and the command can run again.
  const removed = await dockerText(['run', '--rm', '-i', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', '65532:65532', '--volume', volume + ':/sources:rw', '--entrypoint', 'sh', image, '-c', 'set -e; cd /sources; ' + removeFilesCommand(id)]);
  if (!/^\d+$/.test(removed)) throw new Error('Could not count the removed files: ' + removed);
  const rows = await sql(container, purgeScript(id, Number(removed)));
  say('Deleted workspace ' + id + ': ' + rows.split('\n')[0] + ' rows and ' + removed + ' files. Backups keep older copies until they are deleted.');
}

async function main() {
  const [command, id] = positionals;
  if (command === 'list' && !id) {
    const { container } = await target(values.project);
    say((await sql(container, LIST_SCRIPT)) || 'No workspace is waiting for deletion.');
  } else if (command === 'run' && id && positionals.length === 2) await run(id, values.project);
  else throw new Error('Usage: pnpm workspace:delete list | run <workspace id> [--project <name>]');
}

main().catch((error: unknown) => { process.stderr.write((error as Error).message + '\n'); process.exitCode = 1; });
