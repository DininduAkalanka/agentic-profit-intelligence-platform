import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { SignJWT } from 'jose';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { comparePurchases } from '../../../packages/financial-domain/src/index.ts';
import { invoiceSchema } from '../../../packages/contracts/src/schemas.ts';
import { createApp } from '../src/app.js';
import { TenantAccess, type TenantSettings } from '../src/tenancy/access.js';

const issuer = 'https://identity.example.test/auth/v1';
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
function localUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') throw Error('Disposable harness required');
  return url.href;
}
const settings: TenantSettings = { databaseUrl: localUrl('T03_TEST_DATABASE_URL','profitguard_app'),
  issuer, audience: 'authenticated', poolSize: 1, jwks: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'ES256' }] } };
const owner = new pg.Pool({ connectionString: localUrl('T03_FIXTURE_OWNER_URL','profitguard_owner') });
const restricted = new pg.Pool({ connectionString: settings.databaseUrl, max: 1 });
const access = new TenantAccess(settings);
let app: Awaited<ReturnType<typeof createApp>>;
let a: string, b: string, tokenA: string, tokenB: string, memberA: string;
const subjectA = randomUUID(), subjectB = randomUUID();
const bearer = async (sub: string, email: string, verified = true) => 'Bearer ' +
  await new SignJWT({ email, email_verified: verified, role: 'owner' }).setSubject(sub).setAudience('authenticated').setIssuer(issuer)
    .setExpirationTime('5m').setProtectedHeader({ alg: 'ES256', kid: 'test' }).sign(privateKey);
const api = (method: 'GET'|'POST'|'PATCH', url: string, auth?: string, body?: object) =>
  app.inject({ method, url: '/api/v1' + url, headers: auth ? { authorization: auth } : {}, ...(body ? { payload: body } : {}) });
function status(response: LightMyRequestResponse, expected: number) {
  expect(response.statusCode, 'Safe response code: ' + String(response.statusCode)).toBe(expected);
  return response;
}
const newWorkspace = async (auth: string, name: string) =>
  status(await api('POST','/tenants',auth,{ name, timezone: 'Asia/Colombo', currency: 'USD' }),201).json<{id:string}>().id;
const issue = async (tenant: string, email: string, role = 'viewer') =>
  status(await api('POST','/tenants/' + tenant + '/invitations',tokenA,{ email,role }),201).json<{id:string;token:string}>();

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows } = await owner.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || rows[0]?.marker !== marker) throw Error('Fresh harness database required');
  app = await createApp(settings);
  await app.init();
  tokenA = await bearer(subjectA,'owner-a@example.test'); tokenB = await bearer(subjectB,'owner-b@example.test');
  a = await newWorkspace(tokenA,'Synthetic A'); b = await newWorkspace(tokenB,'Synthetic B');
  memberA = status(await api('GET','/tenants',tokenA),200).json().items[0].membershipId;
  await owner.query('INSERT INTO suppliers(tenant_id,name) VALUES ($1,$2),($3,$4)',[a,'Supplier A',b,'Supplier B']);
});
afterAll(async () => { await app?.close(); await access.onModuleDestroy(); await owner.end(); await restricted.end(); });

it('requires the restricted login and forced policies on all tenant tables', async () => {
  const { rows } = await restricted.query('SELECT current_user AS login,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=current_user');
  expect(rows[0]).toEqual({ login:'profitguard_app', rolsuper:false, rolbypassrls:false, rolcreaterole:false, rolcreatedb:false });
  const catalog = await restricted.query("SELECT relname,relrowsecurity,relforcerowsecurity,pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relname <> '_prisma_migrations'");
  expect(catalog.rows.map(table => table.relname).sort()).toEqual([
    'audit_events','invitations','invoice_lines','invoice_revisions','invoices','manual_documents','manual_drafts',
    'manual_receipts','memberships','organizations','products','suppliers','unit_mappings',
  ]);
  expect(catalog.rows.every(t => t.relrowsecurity && t.relforcerowsecurity && t.owner === 'profitguard_owner')).toBe(true);
  expect((await restricted.query('SELECT id FROM suppliers')).rows).toEqual([]);
  for (const table of ['invitations','audit_events','_prisma_migrations']) {
    const privileges = await restricted.query("SELECT has_table_privilege(current_user,$1,'UPDATE') AS edit,has_table_privilege(current_user,$1,'SELECT') AS read",[table]);
    expect(privileges.rows[0]).toEqual({ edit:false,read:false });
  }
  const unsafe = new TenantAccess({ ...settings,databaseUrl:localUrl('T03_FIXTURE_OWNER_URL','profitguard_owner') });
  try { await expect(unsafe.transact(await unsafe.authenticate(tokenA),a,tx => tx.supplier.count())).rejects.toMatchObject({ status:503 }); }
  finally { await unsafe.onModuleDestroy(); }
});

it('returns the same private 404 for foreign and unknown workspaces, authenticates before validating', async () => {
  const malformed = status(await api('POST','/tenants',undefined,{ invalid:true }),401);
  expect(malformed.headers['content-type']).toContain('application/problem+json');
  for (const target of [a, randomUUID()]) {
    const denied = status(await api('GET','/tenants/' + target + '/suppliers',tokenB),404);
    expect(denied.json().code).toBe('workspace_unavailable');
    expect(denied.headers['cache-control']).toContain('no-store');
  }
  const list = status(await api('GET','/tenants',tokenB),200).json().items;
  expect(list.map((x:{id:string}) => x.id)).toEqual([b]);
  expect(status(await api('GET','/tenants/' + a + '/suppliers',tokenA),200).json().items[0].name).toBe('Supplier A');
  status(await api('POST','/tenants',tokenA,{ name:'X',timezone:'UTC',currency:'USD',subject:subjectB }),422);
});

it('binds invite acceptance to verified email, consumes the token once and revokes on the next request', async () => {
  const subject = randomUUID(), email = 'reviewer@example.test', token = await bearer(subject,email);
  const invite = await issue(a,email,'reviewer');
  const accept = (auth:string) => api('POST','/invitations/accept',auth,{ token:invite.token });
  status(await accept(tokenB),404); status(await accept(await bearer(subject,email,false)),404);
  const attempts = await Promise.all([accept(token),accept(token)]);
  expect(attempts.map(r => r.statusCode).sort()).toEqual([200,404]);
  const stored = await owner.query('SELECT token_hash,accepted_at FROM invitations WHERE id=$1',[invite.id]);
  expect(stored.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
  expect(stored.rows[0].accepted_at).toBeTruthy();
  status(await api('POST','/tenants/' + a + '/invitations',token,{ email:'no@example.test', role:'admin' }),403);
  status(await api('GET','/tenants/' + a + '/members',token),403);
  const roster = status(await api('GET','/tenants/' + a + '/members',tokenA),200).json().items;
  const target = roster.find((m:{email:string}) => m.email === email).id;
  status(await api('GET','/tenants/' + a + '/suppliers',token),200);
  status(await api('PATCH','/tenants/' + a + '/members/' + target,tokenA,{ role:'reviewer',active:false }),200);
  status(await api('GET','/tenants/' + a + '/suppliers',token),404);
  expect((await owner.query("SELECT details FROM audit_events WHERE target_id=$1 AND action='membership_changed'",[target])).rows[0].details)
    .toEqual({ oldRole:'reviewer',oldActive:true,newRole:'reviewer',newActive:false });
});

it('protects the last owner, refuses expired invitations and forbids an admin promoting themselves', async () => {
  status(await api('PATCH','/tenants/' + a + '/members/' + memberA,tokenA,{ role:'admin',active:true }),409);
  const email = 'admin@example.test', token = await bearer(randomUUID(),email), expired = await issue(a,email,'admin');
  await owner.query("UPDATE invitations SET expires_at=now()-interval '1 minute' WHERE id=$1",[expired.id]);
  status(await api('POST','/invitations/accept',token,{ token:expired.token }),404);
  const fresh = await issue(a,email,'admin');
  const membership = status(await api('POST','/invitations/accept',token,{ token:fresh.token }),200).json().membershipId;
  status(await api('PATCH','/tenants/' + a + '/members/' + membership,token,{ role:'owner',active:true }),403);
});

it('serializes competing owner removals over independent pools', async () => {
  const other = await createApp(settings);
  try {
    await other.init();
    const workspace = await newWorkspace(tokenA,'Concurrent owner fixture');
    const myMembership = status(await api('GET','/tenants',tokenA),200).json().items.find((m:{id:string}) => m.id === workspace).membershipId;
    const email = 'second-owner@example.test', second = await bearer(randomUUID(),email);
    const invite = await issue(workspace,email);
    const secondId = status(await api('POST','/invitations/accept',second,{ token:invite.token }),200).json().membershipId;
    const path = '/tenants/' + workspace + '/members/';
    status(await api('PATCH',path + secondId,tokenA,{ role:'owner',active:true }),200);
    const payload = { role:'viewer',active:false };
    const responses = await Promise.all([api('PATCH',path+myMembership,tokenA,payload),
      other.inject({method:'PATCH',url:'/api/v1'+path+secondId,headers:{authorization:second},payload})]);
    expect(responses.map(r => r.statusCode).sort()).toEqual([200,409]);
    expect((await owner.query("SELECT id FROM memberships WHERE tenant_id=$1 AND role='owner' AND active",[workspace])).rowCount).toBe(1);
  } finally { await other.close(); }
});

it('clears identity after commit and rollback on the same backend; enforces viewer write denial in SQL', async () => {
  const db = await restricted.connect();
  try {
    const pid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    for (const [tenant,sub,end] of [[a,subjectA,'COMMIT'],[b,subjectB,'ROLLBACK']] as const) {
      await db.query('BEGIN');
      await db.query("SELECT set_config('profitguard.tenant',$1,true),set_config('profitguard.subject',$2,true),set_config('profitguard.issuer',$3,true)",[tenant,sub,issuer]);
      expect((await db.query('SELECT DISTINCT tenant_id FROM suppliers')).rows).toEqual([{ tenant_id:tenant }]);
      await db.query('SAVEPOINT forbidden_write');
      await expect(db.query('INSERT INTO suppliers(tenant_id,name) VALUES($1,$2)',[tenant === a ? b : a,'Foreign write'])).rejects.toMatchObject({ code:'42501' });
      await db.query('ROLLBACK TO SAVEPOINT forbidden_write');
      await db.query(end);
      expect((await db.query('SELECT id FROM suppliers')).rows).toEqual([]);
      expect((await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).toBe(pid);
    }
    const email = 'viewer@example.test', sub = randomUUID(), token = await bearer(sub,email), invite = await issue(a,email);
    status(await api('POST','/invitations/accept',token,{ token:invite.token }),200);
    await db.query('BEGIN');
    await db.query("SELECT set_config('profitguard.tenant',$1,true),set_config('profitguard.subject',$2,true),set_config('profitguard.issuer',$3,true)",[a,sub,issuer]);
    await expect(db.query('INSERT INTO suppliers(tenant_id,name) VALUES($1,$2)',[a,'Denied'])).rejects.toMatchObject({ code:'42501' });
    await db.query('ROLLBACK');
  } finally { db.release(); }
});

it('clears transaction-local context on the same backend used by the real Prisma wrapper', async () => {
  const pool = new pg.Pool({ connectionString:settings.databaseUrl,max:1 });
  const service = new TenantAccess(settings,new PrismaPg(pool));
  try {
    const identity = await service.authenticate(tokenA);
    const pid = await service.transact(identity,a,async tx => {
      const [row] = await tx.$queryRaw<{pid:number}[]>`SELECT pg_backend_pid() AS pid`;
      expect((await tx.supplier.findMany()).every(s => s.tenantId === a)).toBe(true);
      return row!.pid;
    });
    async function checkIdle() {
      const {rows} = await pool.query(`SELECT pg_backend_pid() AS pid, guard.subject() IS NULL AND guard.tenant() IS NULL
        AND guard.issuer() IS NULL AND nullif(current_setting('profitguard.email',true),'') IS NULL AS clear,
        (SELECT count(*)::integer FROM suppliers) AS visible`);
      expect(rows).toEqual([{ pid,clear:true,visible:0 }]);
    }
    await checkIdle();
    await expect(service.transact(identity,a,async tx => {
      await tx.$executeRaw`INSERT INTO suppliers(tenant_id,name) VALUES(${a}::uuid,'Rolled back fixture')`;
      throw new Error('Fixture rollback');
    })).rejects.toMatchObject({status:503});
    await checkIdle();
    expect((await owner.query("SELECT id FROM suppliers WHERE tenant_id=$1 AND name='Rolled back fixture'",[a])).rowCount).toBe(0);
    const rows = await service.transact(await service.authenticate(tokenB),b,tx => tx.supplier.findMany());
    expect(rows.map(row => row.name)).toEqual(['Supplier B']);
  } finally { await service.onModuleDestroy(); await pool.end(); }
});

it('round-trips the original money and quantities through Prisma and rejects cross-tenant foreign keys', async () => {
  const supplier = (await owner.query('SELECT id FROM suppliers WHERE tenant_id=$1',[a])).rows[0].id;
  const product = (await owner.query("INSERT INTO products(tenant_id,name,base_unit) VALUES($1,'Synthetic rice','g') RETURNING id",[a])).rows[0].id;
  await expect(owner.query('INSERT INTO invoices(tenant_id,supplier_id) VALUES($1,$2)',[b,supplier])).rejects.toMatchObject({ code:'23503' });
  await expect(owner.query('INSERT INTO unit_mappings(tenant_id,supplier_id,product_id,approved_by,base_units_per_pack,version) VALUES($1,$2,$3,$4,1,1)',[b,supplier,product,memberA])).rejects.toMatchObject({ code:'23503' });
  const docs = [];
  for (const [date,cost] of [['2026-11-01','200.00'],['2026-11-03','210.01']] as const) {
    const invoice = (await owner.query('INSERT INTO invoices(tenant_id,supplier_id) VALUES($1,$2) RETURNING id',[a,supplier])).rows[0].id;
    const revision = (await owner.query("INSERT INTO invoice_revisions(tenant_id,supplier_id,invoice_id,revision,invoice_date,currency) VALUES($1,$2,$3,1,$4,'USD') RETURNING id",[a,supplier,invoice,date])).rows[0].id;
    await owner.query('INSERT INTO invoice_lines(tenant_id,supplier_id,revision_id,product_id,net_cost,base_quantity) VALUES($1,$2,$3,$4,$5,$6)',[a,supplier,revision,product,cost,'30000']);
    const row = await access.transact(await access.authenticate(tokenA),a,tx => tx.invoiceLine.findFirstOrThrow({ where:{revisionId:revision} }));
    const fixture = invoiceSchema.parse(JSON.parse(readFileSync('tests/fixtures/purchase-invoice.v1.json','utf8')));
    Object.assign(fixture,{ tenantId:a,supplierId:supplier,revisionId:revision,date,total:row.netCost.toFixed(2) });
    Object.assign(fixture.lines[0]!,{ id:row.id,productId:product,subtotal:row.netCost.toFixed(2),quantity:row.baseQuantity.toFixed(),unit:'g',baseUnit:'g',pack:null });
    docs.push(fixture);
  }
  const [prev,next] = docs;
  expect(comparePurchases(prev,prev!.lines[0]!.id,next,next!.lines[0]!.id)).toMatchObject({ comparison:{ changePct:'5.01',increaseAlert:true,estimatedImpact:'10.01' } });
});
