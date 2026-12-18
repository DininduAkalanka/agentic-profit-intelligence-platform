import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Encrypted backups of the database and the uploaded files (docs/15). Everything runs through the local Docker socket:
// no database port is opened, and nothing is written to disk before it is encrypted.

const MAGIC = Buffer.from('PGBACKUP1');
const NONCE = 12, TAG = 16, HEAD = MAGIC.length + NONCE;

export type Part = { sha256: string; bytes: number };

function meter() {
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = new Transform({ transform(chunk: Buffer, _encoding, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk); } });
  return { stream, result: (): Part => ({ sha256: hash.digest('hex'), bytes }) };
}

// AES-256-GCM. The label (backup ID and part name) is authenticated, so parts of two backups cannot be mixed.
// `finished` is awaited before the file is sealed: a source that failed half-way must not look like a whole backup.
export async function seal(source: Readable, path: string, key: Buffer, label: string, finished: Promise<unknown> = Promise.resolve()): Promise<Part> {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(label));
  const plain = meter();
  // Never replaces a file that is already there.
  const file = (await open(path, 'wx', 0o600)).createWriteStream();
  const closed = once(file, 'close');
  closed.catch(() => {});
  try {
    file.write(Buffer.concat([MAGIC, nonce]));
    await Promise.all([pipeline(source, plain.stream, cipher, file, { end: false }), finished]);
    file.end(cipher.getAuthTag());
    await closed;
    return plain.result();
  } catch (error) {
    file.destroy();
    await closed.catch(() => {});
    await rm(path, { force: true });
    throw error;
  }
}

async function decrypt(path: string, key: Buffer, label: string, target: Writable) {
  const file = await open(path);
  let decipher;
  try {
    const { size } = await file.stat();
    const head = Buffer.alloc(HEAD), tag = Buffer.alloc(TAG);
    if (size < HEAD + TAG) throw new Error('Not a backup file');
    await file.read(head, 0, HEAD, 0);
    await file.read(tag, 0, TAG, size - TAG);
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a backup file');
    decipher = createDecipheriv('aes-256-gcm', key, head.subarray(MAGIC.length)).setAAD(Buffer.from(label)).setAuthTag(tag);
    const plain = meter();
    const body = size === HEAD + TAG ? [] : createReadStream(path, { start: HEAD, end: size - TAG - 1 });
    await pipeline(body, decipher, plain.stream, target);
    return plain.result();
  } finally { await file.close(); }
}

// Check the whole file before a single byte of it is used, because GCM proves nothing until its end.
export async function verify(path: string, key: Buffer, label: string): Promise<Part> {
  try {
    return await decrypt(path, key, label, new Writable({ write(_chunk, _encoding, done) { done(); } }));
  } catch (error) {
    throw new Error('This backup part is damaged, was changed, or belongs to another key or backup: ' + label, { cause: error });
  }
}

export async function unseal(path: string, key: Buffer, label: string, target: Writable) {
  await verify(path, key, label);
  return decrypt(path, key, label, target);
}

// Run docker with an argument list, never through a host shell.
export function docker(args: string[], errors: (text: string) => void = () => {}) {
  const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let problems = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => { problems = (problems + text).slice(-4000); errors(text); });
  // A child that stops early closes its input; its exit code says why.
  child.stdin.on('error', () => {});
  const finished = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('docker ' + args[0] + ' failed (' + code + '): ' + problems.trim())));
  });
  // The caller always awaits `finished`, sometimes only after the streams.
  finished.catch(() => {});
  return { input: child.stdin, output: child.stdout, finished };
}

export async function dockerText(args: string[], input = ''): Promise<string> {
  const run = docker(args);
  run.input.end(input);
  let text = '';
  run.output.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
  await run.finished;
  return text.trim();
}

// Send a part into a container. If reading the part fails, the input is closed so that the container stops too.
async function feed(run: ReturnType<typeof docker>, write: (target: Writable) => Promise<unknown>) {
  run.output.resume();
  const results = await Promise.allSettled([write(run.input).catch((error: unknown) => { run.input.destroy(); throw error; }), run.finished]);
  const problems = results.filter(result => result.status === 'rejected').map(result => (result.reason as Error).message);
  if (problems.length) throw new Error(problems.join('\n'));
}

// Inside the database container only. The password comes from the container's own secret and never leaves it.
const inDatabase = (container: string, command: string) => ['exec', '-i', container, 'sh', '-c',
  'export PGPASSWORD="${POSTGRES_PASSWORD:-$(cat /run/secrets/bootstrap-password)}"; exec ' + command];
const PSQL = 'psql --no-psqlrc --quiet --tuples-only --no-align --set ON_ERROR_STOP=1 --username postgres --dbname profitguard';

export const sql = (container: string, script: string) => dockerText(inDatabase(container, PSQL), script);

// One line for each table (rows and a hash of them) and each kind of rule. Equal lines mean an equal database.
// PostgreSQL prints some CHECK rules with other brackets and text casts after any reload, so those two are left out there.
const acl = (column: string, kind: string, owner: string) =>
  `(SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(coalesce(${column}, acldefault('${kind}', ${owner}))) a)`;
const FINGERPRINT = `
SET timezone = 'UTC'; SET datestyle = 'ISO'; SET search_path = pg_catalog;
SELECT format('SELECT %L || count(*) || '' '' || encode(sha256(convert_to(coalesce(string_agg(h, '''' ORDER BY h), ''''), ''UTF8'')), ''hex'') FROM (SELECT encode(sha256(convert_to(t::text, ''UTF8'')), ''hex'') h FROM %I.%I t) s',
  'table ' || n.nspname || '.' || c.relname || ' ', n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND n.nspname IN ('public', 'guard') ORDER BY n.nspname, c.relname \\gexec
WITH objects(kind, body) AS (
  SELECT 'relation', concat_ws(' ', n.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner), ${acl('c.relacl', 'r', 'c.relowner')})
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'guard') AND c.relkind IN ('r', 'v', 'm', 'S')
  UNION ALL SELECT 'column', concat_ws(' ', a.attrelid::regclass, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
      (SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(a.attacl) x))
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname IN ('public', 'guard') AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL SELECT 'policy', p::text FROM pg_policies p
  UNION ALL SELECT 'constraint', concat_ws(' ', conrelid::regclass, conname, convalidated,
      CASE contype WHEN 'c' THEN regexp_replace(pg_get_constraintdef(c.oid), '[()]|::text(\\[\\])?', '', 'g') ELSE pg_get_constraintdef(c.oid) END)
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname IN ('public', 'guard')
  UNION ALL SELECT 'index', indexdef FROM pg_indexes WHERE schemaname IN ('public', 'guard')
  UNION ALL SELECT 'trigger', pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
  UNION ALL SELECT 'function', concat_ws(' ', pg_get_functiondef(p.oid), pg_get_userbyid(p.proowner), ${acl('p.proacl', 'f', 'p.proowner')})
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'guard') AND p.prokind = 'f'
  UNION ALL SELECT 'schema', concat_ws(' ', nspname, pg_get_userbyid(nspowner), ${acl('nspacl', 'n', 'nspowner')}) FROM pg_namespace WHERE nspname IN ('public', 'guard')
  UNION ALL SELECT 'database', concat_ws(' ', datname, pg_get_userbyid(datdba), ${acl('datacl', 'd', 'datdba')}) FROM pg_database WHERE datname = current_database()
  UNION ALL SELECT 'role', concat_ws(' ', rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls)
    FROM pg_roles WHERE rolname LIKE 'profitguard%'
)
SELECT 'rules ' || kind || ' ' || count(*) || ' ' || encode(sha256(convert_to(string_agg(body, E'\\n' ORDER BY body COLLATE "C"), 'UTF8')), 'hex')
FROM objects GROUP BY kind ORDER BY kind;
`;

// Every invoice file the database names, as its path in the store and its SHA-256.
const FILES = "SELECT 'file objects/' || tenant_id || '/' || storage_key || ' ' || sha256 FROM public.source_files WHERE removed_at IS NULL;";

const lines = (text: string, kind = /^(?:table|rules) /) => text.split('\n').map(line => line.trim()).filter(line => kind.test(line));
export const fingerprint = async (container: string) => lines(await sql(container, FINGERPRINT));
export const listFiles = async (container: string) => lines(await sql(container, FILES), /^file /);

// The dump goes to standard output. The fingerprint and the file list are read from the very same snapshot, so they
// always agree with it even while people keep working, and travel on standard error.
export function dumpDatabase(container: string) {
  let notes = '';
  const run = docker(inDatabase(container, PSQL), text => { notes += text; });
  run.input.end(`
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;
SELECT pg_export_snapshot() AS snapshot \\gset
\\setenv SNAPSHOT :snapshot
\\! pg_dump --format=custom --username=postgres --dbname=profitguard --snapshot="$SNAPSHOT"
\\if :SHELL_ERROR
DO $$ BEGIN RAISE EXCEPTION 'pg_dump failed'; END $$;
\\endif
\\o | cat >&2
${FINGERPRINT}
${FILES}
\\o
COMMIT;
`);
  return { output: run.output, finished: run.finished, fingerprint: () => lines(notes), files: () => lines(notes, /^file /) };
}

// Only for a database that was just created with its roles. Any error undoes the whole restore.
export async function restoreDatabase(container: string, write: (target: Writable) => Promise<unknown>) {
  const tables = await sql(container, "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'guard');");
  if (tables !== '0') throw new Error('Refusing to restore: the target database is not empty');
  await feed(docker(inDatabase(container, 'pg_restore --username=postgres --dbname=profitguard --single-transaction --exit-on-error')), write);
}

// With the app's own limited role: each workspace owner sees every invoice of that workspace and none of another.
export async function checkTenants(container: string): Promise<number> {
  return Number(await sql(container, `
CREATE TEMP TABLE checked(n int);
DO $$
DECLARE member record; other record; expected bigint; seen bigint; n int := 0;
BEGIN
  SET LOCAL ROLE profitguard_app;
  SELECT count(*) INTO seen FROM public.manual_documents;
  RESET ROLE;
  IF seen <> 0 THEN RAISE EXCEPTION 'rows are visible without an identity'; END IF;
  FOR member IN SELECT tenant_id, issuer, subject FROM public.memberships WHERE role = 'owner' AND active ORDER BY tenant_id LIMIT 50 LOOP
    SELECT count(*) INTO expected FROM public.manual_documents WHERE tenant_id = member.tenant_id;
    PERFORM set_config('profitguard.issuer', member.issuer, true), set_config('profitguard.subject', member.subject::text, true),
      set_config('profitguard.tenant', member.tenant_id::text, true);
    SET LOCAL ROLE profitguard_app;
    SELECT count(*) INTO seen FROM public.manual_documents;
    RESET ROLE;
    IF seen <> expected THEN RAISE EXCEPTION 'an owner sees % of % documents', seen, expected; END IF;
    FOR other IN SELECT id FROM public.organizations o WHERE NOT EXISTS (SELECT 1 FROM public.memberships m
        WHERE m.tenant_id = o.id AND m.issuer = member.issuer AND m.subject = member.subject) ORDER BY id LIMIT 20 LOOP
      PERFORM set_config('profitguard.tenant', other.id::text, true);
      SET LOCAL ROLE profitguard_app;
      SELECT count(*) INTO seen FROM public.manual_documents;
      RESET ROLE;
      IF seen <> 0 THEN RAISE EXCEPTION 'a person sees another workspace'; END IF;
    END LOOP;
    n := n + 1;
  END LOOP;
  INSERT INTO checked VALUES (n);
END $$;
SELECT n FROM checked;`));
}

// The stored files, read by a throwaway container without a network. Half-written uploads in staging are left out.
const volume = (image: string, name: string, mode: 'ro' | 'rw', command: string) => ['run', '--rm', '-i', '--network', 'none', '--read-only',
  '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '65532:65532', '--volume', name + ':/sources:' + mode,
  '--entrypoint', 'sh', image, '-c', 'set -e; cd /sources; ' + command];

// No output at all when nothing was ever uploaded.
export function packFiles(image: string, name: string) {
  const run = docker(volume(image, name, 'ro', 'if [ -d objects ]; then exec tar -cf - objects; fi'));
  run.input.end();
  return run;
}

export async function unpackFiles(image: string, name: string, write: (target: Writable) => Promise<unknown>) {
  await feed(docker(volume(image, name, 'rw', 'if [ -n "$(ls -A)" ]; then echo "the file store is not empty" >&2; exit 1; fi; umask 077; exec tar -xf -')), write);
}

// Every listed file must exist with the recorded content.
export async function checkFiles(wanted: string[], image: string, name: string) {
  const found = new Map((await dockerText(volume(image, name, 'ro', 'if [ -d objects ]; then find objects -type f -exec sha256sum {} +; fi')))
    .split('\n').filter(Boolean).map(line => [line.slice(66), line.slice(0, 64)]));
  const damaged = wanted.filter(line => { const [, path, hash] = line.split(' '); return found.get(path!) !== hash; }).length;
  return { wanted: wanted.length, damaged };
}
