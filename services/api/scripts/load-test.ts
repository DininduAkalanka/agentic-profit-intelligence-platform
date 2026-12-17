import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { SignJWT } from 'jose';
import { docker, dockerText, sql } from './backup.ts';

// pnpm loadtest: measures a throwaway copy of the local stack, filled with synthetic data, and removes it (docs/18).
// It always starts its own stack and has no address option, so it cannot load any other system.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const number = (text: string, least: number, most: number) => {
  const value = Number(text);
  if (!Number.isInteger(value) || value < least || value > most) throw new Error('Expected a number from ' + least + ' to ' + most + ', not ' + text);
  return value;
};
const { values } = parseArgs({ options: {
  users: { type: 'string', default: '5,20,50' }, seconds: { type: 'string', default: '30' }, pause: { type: 'string', default: '1000' },
  workspaces: { type: 'string', default: '5' }, invoices: { type: 'string', default: '2000' }, queue: { type: 'string', default: '10,50' },
  photos: { type: 'string', default: '10' } } });
const steps = values.users.split(',').map(text => number(text, 1, 200));
const seconds = number(values.seconds, 1, 600), pause = number(values.pause, 0, 60_000), workspaces = number(values.workspaces, 1, 20);
const invoices = number(values.invoices, 10, 20_000), photos = number(values.photos, 0, 50);
const queues = values.queue.split(',').filter(Boolean).map(text => number(text, 1, 200));

const say = (text: string) => process.stdout.write(text + '\n');
const project = 'profitguard-load-' + randomBytes(4).toString('hex');
const folder = mkdtempSync(join(tmpdir(), 'profitguard-load-'));
const overlay = join(folder, 'compose.load.yaml');
const compose = ['compose', '--project-directory', root, '-p', project, '-f', join(root, 'compose.yaml'), '-f', join(root, 'compose.tenancy.yaml'), '-f', overlay];
const issuer = 'urn:profitguard:local:synthetic';

type Sample = { name: string; ms: number; problem: string | null };
type User = { token: string; tenant: string; documents: string[]; own: { id: string; revision: number }; draft: object };
let origin = '', database = '';

function summary(samples: Sample[]) {
  const times = samples.filter(sample => !sample.problem).map(sample => sample.ms).sort((a, b) => a - b);
  const at = (share: number) => times.length ? Math.round(times[Math.ceil(times.length * share) - 1]!) : null;
  return { requests: samples.length, failed: samples.length - times.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

async function call(user: Pick<User, 'token' | 'tenant'>, method: string, path: string, body?: object | Buffer, type = 'application/json') {
  const started = performance.now();
  try {
    const response = await fetch(origin + '/api/v1/tenants/' + user.tenant + path, { method, signal: AbortSignal.timeout(30_000),
      headers: { authorization: 'Bearer ' + user.token, ...(body ? { 'content-type': type, 'idempotency-key': randomUUID() } : {}) },
      ...(body ? { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) } : {}) });
    const text = await response.text();
    const value = response.headers.get('content-type')?.includes('json') ? JSON.parse(text) as Record<string, unknown> : {};
    return { ms: performance.now() - started, value, problem: response.ok ? null : response.status + ' ' + String(value.code ?? 'no code') };
  } catch (error) {
    return { ms: performance.now() - started, value: {}, problem: error instanceof Error ? error.name : 'error' };
  }
}

// What people do most: open the list and an invoice, look at the figures, save a draft. Weights out of 100.
const actions: [string, number, (user: User) => Promise<Sample>][] = [];
const read = (name: string, weight: number, path: (user: User) => string) =>
  actions.push([name, weight, async user => { const { ms, problem } = await call(user, 'GET', path(user)); return { name, ms, problem }; }]);
read('invoice list', 25, () => '/documents');
read('invoice', 25, user => '/documents/' + user.documents[Math.floor(Math.random() * user.documents.length)]! + '/draft');
read('dashboard', 20, () => '/dashboard');
read('price history', 10, () => '/price-observations');
read('price alerts', 10, () => '/alerts?status=open');
actions.push(['save draft', 10, async user => {
  const { ms, problem } = await call(user, 'PUT', '/documents/' + user.own.id + '/draft', { expectedRevision: user.own.revision, draft: user.draft });
  if (!problem) user.own.revision += 1;
  return { name: 'save draft', ms, problem };
}]);
function choose() {
  let left = Math.random() * 100;
  return actions.find(([, weight]) => (left -= weight) < 0) ?? actions[0]!;
}

async function start() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const kid = randomBytes(12).toString('hex');
  writeFileSync(join(folder, 'jwks'), JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256' }] }));
  writeFileSync(overlay, 'services:\n  ingress:\n    ports: !override ["127.0.0.1::3000"]\nsecrets:\n  public-jwks: {file: ' + JSON.stringify(join(folder, 'jwks')) + '}\n');
  say('Starting ' + project);
  await dockerText([...compose, 'up', '--build', '--detach', '--wait']);
  database = await dockerText([...compose, 'ps', '-q', 'database']);
  origin = 'http://' + await dockerText([...compose, 'port', 'ingress', '3000']);
  return (subject: string) => new SignJWT({ email: 'load@example.test', email_verified: true }).setProtectedHeader({ alg: 'ES256', kid })
    .setSubject(subject).setIssuer(issuer).setAudience('authenticated').setExpirationTime('2h').sign(privateKey);
}

// Each workspace: 10 suppliers, 200 products, the given number of approved invoices with 5 lines over two years, and 40 open drafts.
async function fill(subjects: string[]) {
  await sql(database, `
BEGIN;
CREATE TEMP TABLE w AS SELECT gen_random_uuid() AS id, n FROM generate_series(0, ${workspaces - 1}) n;
INSERT INTO organizations(id, name, timezone, currency) SELECT id, 'Load ' || n, 'Asia/Colombo', 'USD' FROM w;
INSERT INTO memberships(tenant_id, issuer, subject, role) SELECT w.id, '${issuer}', s.subject::uuid, 'reviewer'
  FROM unnest(ARRAY['${subjects.join("','")}']) WITH ORDINALITY s(subject, k) JOIN w ON w.n = (s.k - 1) % ${workspaces};
CREATE TEMP TABLE m AS SELECT DISTINCT ON (tenant_id) tenant_id, id FROM memberships ORDER BY tenant_id, id;
INSERT INTO suppliers(tenant_id, name) SELECT w.id, 'Supplier ' || g FROM w, generate_series(1, 10) g;
INSERT INTO products(tenant_id, name, base_unit) SELECT w.id, 'Product ' || g, 'kg' FROM w, generate_series(1, 200) g;
CREATE TEMP TABLE s AS SELECT *, row_number() OVER (PARTITION BY tenant_id ORDER BY id) - 1 AS k FROM suppliers;
CREATE TEMP TABLE p AS SELECT *, row_number() OVER (PARTITION BY tenant_id ORDER BY id) - 1 AS k FROM products;
CREATE TEMP TABLE i AS SELECT gen_random_uuid() AS id, gen_random_uuid() AS revision_id, w.id AS tenant_id, s.id AS supplier_id, g,
    (now() - interval '2 years' * (1 - g / ${invoices}.0)) AS at, 'INV-' || g AS number
  FROM w CROSS JOIN generate_series(1, ${invoices}) g JOIN s ON s.tenant_id = w.id AND s.k = g % 10;
CREATE TEMP TABLE l AS SELECT i.*, p.id AS product_id, n AS position, (10 + (p.k % 40) + abs(hashtext(i.id::text || n)) % 5)::numeric(16, 2) AS cost
  FROM i CROSS JOIN generate_series(0, 4) n JOIN p ON p.tenant_id = i.tenant_id AND p.k = (i.g % 10) * 20 + (i.g / 10 + n * 4) % 20;
INSERT INTO invoices(id, tenant_id, supplier_id) SELECT id, tenant_id, supplier_id FROM i;
INSERT INTO invoice_revisions(id, tenant_id, supplier_id, invoice_id, revision, invoice_date, currency, invoice_number, total, header_discount, fees,
    freight_basis, approved_by, approved_at, reason)
  SELECT i.revision_id, i.tenant_id, i.supplier_id, i.id, 1, i.at::date, 'USD', i.number, t.total, 0, 0, 'excluded', m.id, i.at, 'Synthetic'
  FROM i JOIN m USING (tenant_id) JOIN (SELECT id, sum(cost) AS total FROM l GROUP BY id) t ON t.id = i.id;
INSERT INTO invoice_lines(tenant_id, supplier_id, revision_id, product_id, net_cost, base_quantity, position, quantity, unit, base_unit, subtotal,
    line_discount, allocated_discount, tax, tax_treatment)
  SELECT tenant_id, supplier_id, revision_id, product_id, cost, 1, position, 1, 'kg', 'kg', cost, 0, 0, 0, 'recoverable' FROM l;
CREATE TEMP TABLE d AS SELECT i.id, i.tenant_id, i.at, i.number, true AS approved, jsonb_build_object('supplierId', i.supplier_id, 'invoiceNumber', i.number,
    'date', to_char(i.at, 'YYYY-MM-DD'), 'currency', 'USD', 'freightBasis', 'excluded', 'headerDiscount', '0', 'fees', '0', 'total', sum(l.cost)::text,
    'lines', jsonb_agg(jsonb_build_object('productId', l.product_id, 'mappingId', NULL, 'quantity', '1', 'unit', 'kg', 'subtotal', l.cost::text,
      'lineDiscount', '0', 'discountEligible', true, 'tax', '0', 'taxTreatment', 'recoverable') ORDER BY l.position)) AS payload
  FROM i JOIN l USING (id) GROUP BY i.id, i.tenant_id, i.supplier_id, i.at, i.number;
INSERT INTO d SELECT gen_random_uuid(), tenant_id, now(), 'OPEN-' || n, false, jsonb_set(payload, '{invoiceNumber}', to_jsonb('OPEN-' || n))
  FROM (SELECT d.*, row_number() OVER (PARTITION BY tenant_id ORDER BY at DESC) AS n FROM d) newest WHERE n <= 40;
INSERT INTO manual_documents(id, tenant_id, revision, state, invoice_number, approved_revision, approved_key, created_at)
  SELECT id, tenant_id, 1, CASE WHEN approved THEN 'approved' ELSE 'needs_review' END, number, CASE WHEN approved THEN 1 END,
    CASE WHEN approved THEN encode(sha256(id::text::bytea), 'hex') END, at FROM d;
INSERT INTO manual_drafts(tenant_id, document_id, revision, payload, created_at) SELECT tenant_id, id, 1, payload, at FROM d;
COMMIT;
VACUUM ANALYZE;`);
}

async function people(count: number, sign: (subject: string) => Promise<string>, subjects: string[]): Promise<User[]> {
  const rows = (await sql(database, `SELECT m.subject, m.tenant_id, (SELECT string_agg(d.id::text, ',') FROM (SELECT id FROM manual_documents
      WHERE tenant_id = m.tenant_id ORDER BY created_at DESC LIMIT 100) d),
    (SELECT payload FROM manual_drafts d WHERE d.tenant_id = m.tenant_id ORDER BY created_at DESC LIMIT 1) FROM memberships m;`)).split('\n');
  const bySubject = new Map(rows.map(row => { const [subject, tenant, documents, ...draft] = row.split('|');
    return [subject!, { tenant: tenant!, documents: documents!.split(','), draft: JSON.parse(draft.join('|')) as object }]; }));
  return Promise.all(subjects.slice(0, count).map(async (subject, index) => {
    const found = bySubject.get(subject)!, token = await sign(subject);
    const made = await call({ token, tenant: found.tenant }, 'POST', '/documents', { mode: 'manual' });
    if (made.problem) throw new Error('Could not prepare a user: ' + made.problem);
    return { ...found, token, own: { id: made.value.documentId as string, revision: 1 }, draft: { ...found.draft, invoiceNumber: 'MINE-' + index } };
  }));
}

// Processor and memory of each container, and what the database connections are doing, while `work` runs.
async function watch<T>(work: Promise<T>) {
  const peak: Record<string, { cpu: number; mb: number }> = {}, busy: number[] = [], done = new AbortController();
  const units: Record<string, number> = { B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024 };
  const sample = async () => {
    while (!done.signal.aborted) {
      const [stats, active] = await Promise.all([
        dockerText(['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}} {{.MemUsage}}', ...containers]),
        sql(database, "SELECT count(*) FROM pg_stat_activity WHERE usename = 'profitguard_app' AND state <> 'idle';")]);
      busy.push(Number(active));
      for (const line of stats.split('\n')) {
        const [, service, cpu, size, unit] = /^profitguard-load-[0-9a-f]+-(\w+)-1 ([\d.]+)% ([\d.]+)(\w+)/.exec(line) ?? [];
        if (!service) continue;
        const entry = peak[service] ??= { cpu: 0, mb: 0 };
        entry.cpu = Math.max(entry.cpu, Math.round(Number(cpu)));
        entry.mb = Math.max(entry.mb, Math.round(Number(size) * (units[unit!] ?? 0)));
      }
    }
  };
  const containers = (await dockerText([...compose, 'ps', '-q'])).split('\n').filter(Boolean);
  const sampling = sample();
  try { return { result: await work, peak, busyConnections: Math.max(0, ...busy) }; }
  finally { done.abort(); await sampling.catch(() => {}); }
}

async function step(users: User[]) {
  const samples: Sample[] = [], started = performance.now(), end = started + seconds * 1000;
  let stopped = false;
  const { peak, busyConnections } = await watch(Promise.all(users.map(async user => {
    await delay(Math.random() * Math.max(pause, 200));
    while (performance.now() < end && !stopped) {
      samples.push(await choose()[2](user));
      // Stop instead of pushing a system that is already failing.
      if (samples.length >= 100 && samples.filter(sample => sample.problem).length > samples.length / 5) stopped = true;
      if (pause) await delay(pause * (0.5 + Math.random()));
    }
  })));
  const took = (performance.now() - started) / 1000, problems: Record<string, number> = {};
  for (const { problem } of samples) if (problem) problems[problem] = (problems[problem] ?? 0) + 1;
  const routes = Object.fromEntries(actions.map(([name]) => [name, summary(samples.filter(sample => sample.name === name))]));
  return { users: users.length, stopped, perSecond: Math.round(samples.length / took * 10) / 10, all: summary(samples), routes, problems, peak, busyConnections };
}

// A one-page invoice with its text inside, unique for each file.
function pdf(invoice: string) {
  const text = ['Load Test Foods', 'Invoice No: ' + invoice, 'Date: 2026-11-03', 'Rice 10 kg 12.50', 'Total: USD 12.50'];
  const stream = 'BT /F1 14 Tf 60 760 Td 22 TL ' + text.map(line => '(' + line + ') Tj T*').join(' ') + ' ET';
  const objects = ['<</Type /Catalog /Pages 2 0 R>>', '<</Type /Pages /Count 1 /Kids [3 0 R]>>',
    '<</Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>>>>',
    '<</Length ' + stream.length + '>>\nstream\n' + stream + '\nendstream', '<</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>'];
  let file = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => { const at = file.length; file += (index + 1) + ' 0 obj\n' + body + '\nendobj\n'; return at; });
  const table = file.length;
  file += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map(at => String(at).padStart(10, '0') + ' 00000 n \n').join('');
  return Buffer.from(file + 'trailer\n<</Root 1 0 R /Size 6>>\nstartxref\n' + table + '\n%%EOF\n', 'latin1');
}

async function pictures(count: number) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1240, height: 1754 } }), made: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const rows = Array.from({ length: 12 }, (_, row) => `<tr><td>Product ${row + 1}<td>${row + 1} kg<td>12.50</tr>`).join('');
      await page.setContent(`<body style="font:26px Arial;padding:80px"><h1>Load Test Foods</h1><p>Invoice No: PHOTO-${i}<p>Date: 2026-11-03
        <table cellpadding=14>${rows}</table><p>Total: USD 150.00`);
      made.push(await page.screenshot({ type: 'jpeg', quality: 85 }));
    }
    return made;
  } finally { await browser.close(); }
}

// Upload the files, then release them together. The virus scanner is left out, so its verdict is written directly, in this throwaway database only.
async function queue(kind: string, user: User, files: Buffer[], type: string) {
  const uploads: Sample[] = [];
  for (const file of files) { const { ms, problem } = await call(user, 'POST', '/documents', file, type); uploads.push({ name: 'upload', ms, problem }); }
  const { result, peak } = await watch((async () => {
    await sql(database, `BEGIN; UPDATE source_files SET scan_state = 'clean', scanned_at = now(), scan_engine = 'load test, not scanned' WHERE scan_state = 'pending';
      UPDATE jobs SET state = 'queued', available_at = now(), created_at = now() WHERE state = 'awaiting_scan'; COMMIT;`);
    const limit = Date.now() + 15 * 60_000;
    for (;;) {
      const left = Number(await sql(database, "SELECT count(*) FROM jobs WHERE state IN ('queued', 'extracting');"));
      if (!left) return true;
      if (Date.now() > limit) return false;
      await delay(1000);
    }
  })());
  const rows = (await sql(database, `SELECT state, round(extract(epoch FROM updated_at - available_at) * 1000) FROM jobs ORDER BY created_at DESC LIMIT ${files.length};`))
    .split('\n').map(row => row.split('|'));
  const waits = rows.map(([state, ms]) => ({ name: kind, ms: Number(ms), problem: state === 'needs_review' ? null : state! }));
  return { kind, files: files.length, finished: result, upload: summary(uploads), ready: summary(waits), peak };
}

function table(head: string[], rows: (string | number | null)[][]) {
  const text = [head, ...rows].map(row => row.map(cell => String(cell ?? '-')));
  const widths = head.map((_, column) => Math.max(...text.map(row => row[column]!.length)));
  say('\n' + text.map(row => row.map((cell, column) => column ? cell.padStart(widths[column]!) : cell.padEnd(widths[0]!)).join('  ')).join('\n'));
}

// How busy the whole machine is over five seconds, in percent. Other programs compete with the test, so the report says so.
async function machineBusy() {
  const total = () => cpus().reduce((sum, { times }) => ({ idle: sum.idle + times.idle, all: sum.all + times.idle + times.user + times.sys + times.nice + times.irq }), { idle: 0, all: 0 });
  const before = total();
  await delay(5000);
  const after = total();
  return Math.round(100 * (1 - (after.idle - before.idle) / (after.all - before.all)));
}
const others = async () => (await dockerText(['ps', '--format', '{{.Names}}'])).split('\n').filter(name => name && !name.startsWith(project)).length;

async function main() {
  const subjects = Array.from({ length: Math.max(...steps, 1) }, () => randomUUID());
  // Measured before this test starts anything, so only other programs count.
  const busyBefore = await machineBusy(), othersBefore = await others();
  try {
    const sign = await start();
    say('Filling ' + workspaces + ' workspaces with ' + invoices + ' approved invoices each');
    await fill(subjects);
    await dockerText([...compose, 'restart', 'api']);
    await dockerText([...compose, 'up', '--detach', '--wait', '--no-recreate', 'ingress']);
    const users = await people(subjects.length, sign, subjects);
    const cold: Record<string, number> = {};
    for (const [name, , run] of actions) cold[name] = Math.round((await run(users[0]!)).ms);
    const load = [];
    for (const count of steps) {
      say('Running ' + count + ' users for ' + seconds + ' s');
      load.push(await step(users.slice(0, count)));
      if (load.at(-1)!.stopped) { say('Stopped: more than 20% of the requests failed'); break; }
    }
    const jobs = [];
    for (const count of queues) {
      say('Running ' + count + ' queued PDF files');
      jobs.push(await queue('pdf', users[0]!, Array.from({ length: count }, (_, i) => pdf('PDF-' + count + '-' + i)), 'application/pdf'));
    }
    if (photos) {
      say('Running ' + photos + ' queued photos');
      jobs.push(await queue('photo', users[0]!, await pictures(photos), 'image/jpeg'));
    }
    const report = { commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim(), at: new Date().toISOString(),
      machine: { processor: cpus()[0]?.model, threads: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30), system: process.platform,
        docker: await dockerText(['info', '--format', '{{.NCPU}} CPUs, {{.MemTotal}} bytes']), busyPercentBeforeTest: busyBefore, otherContainers: [othersBefore, await others()] },
      data: { workspaces, invoicesEach: invoices, linesEach: invoices * 5, databaseBytes: Number(await sql(database, 'SELECT pg_database_size(current_database());')) },
      settings: { seconds, pauseMs: pause, mix: Object.fromEntries(actions.map(([name, weight]) => [name, weight])), model: 'none', virusScan: 'not measured' },
      coldMs: cold, load, jobs };
    const output = join(root, '.tools/load');
    mkdirSync(output, { recursive: true });
    const file = join(output, report.at.replace(/[:.]/g, '-') + '.json');
    writeFileSync(file, JSON.stringify(report, null, 2) + '\n');

    table(['milliseconds', 'users', 'requests', 'failed', 'p50', 'p95', 'p99', 'max'], load.flatMap(({ users: count, all, routes }) =>
      Object.entries({ ...routes, 'all requests': all }).map(([name, s]) => [name, count, s.requests, s.failed, s.p50, s.p95, s.p99, s.max])));
    table(['load', 'per second', 'DB connections', 'API CPU %', 'DB CPU %', 'API MB', 'DB MB', 'problems'], load.map(item => [item.users + ' users', item.perSecond,
      item.busyConnections, item.peak.api?.cpu ?? null, item.peak.database?.cpu ?? null, item.peak.api?.mb ?? null, item.peak.database?.mb ?? null, JSON.stringify(item.problems)]));
    table(['queue', 'files', 'upload p95 ms', 'failed', 'ready p50 ms', 'ready p95 ms', 'last ms', 'worker CPU %', 'worker MB'], jobs.map(job => [job.kind, job.files,
      job.upload.p95, job.upload.failed + job.ready.failed, job.ready.p50, job.ready.p95, job.ready.max, job.peak.worker?.cpu ?? null, job.peak.worker?.mb ?? null]));
    say('\nBefore the test the machine was ' + busyBefore + '% busy, with ' + othersBefore + ' other containers running'
      + (busyBefore > 25 ? '. Other programs slowed this run, so do not compare it with others' : ''));
    say('\nReport ' + file);
    if (load.some(item => item.all.failed) || jobs.some(job => !job.finished || job.upload.failed || job.ready.failed)) process.exitCode = 1;
  } finally {
    const down = docker([...compose, 'down', '--volumes', '--rmi', 'local']);
    down.input.end();
    down.output.resume();
    await down.finished.finally(() => rmSync(folder, { recursive: true, force: true }));
    say('Removed ' + project);
  }
}

main().catch((error: unknown) => {
  process.exitCode = 1;
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
});
