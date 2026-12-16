import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { protectWindowsDirectory } from './windows-directory.mjs';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import process from 'node:process';
import { SignJWT } from 'jose';

const directory = new URL('../../../.tools/t03-local/', import.meta.url);
for (const folder of [new URL('../',directory),directory]) {
  if (existsSync(folder) && lstatSync(folder).isSymbolicLink()) throw Error('Expected a regular local project directory');
}
mkdirSync(directory, { recursive: true, mode: 0o700 });
for (const file of readdirSync(directory)) {
  const stat = lstatSync(join(fileURLToPath(directory),file));
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Unexpected linked or nonregular local credential file');
}
if (process.platform === 'win32') {
  protectWindowsDirectory(fileURLToPath(directory));
} else {
  chmodSync(directory,0o700);
}
function save(name, content, flag = 'w') {
  writeFileSync(new URL(name, directory),content, { encoding:'utf8', mode:name.endsWith('.token') || name === 'backup-key' ? 0o600 : 0o644, flag });
}
function secret(name) {
  const path = new URL(name, directory);
  if (!existsSync(path)) save(name,randomBytes(32).toString('hex'),'wx');
  const value = readFileSync(path,'utf8');
  if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Unexpected local password file');
  return value;
}
secret('bootstrap-password');
// The extraction worker's own secret, shared only by the API and the worker container.
secret('worker-token');
// Encrypts the backups. No container gets it.
secret('backup-key');
for (const [role,name] of [['profitguard_owner','owner'],['profitguard_app','runtime']]) {
  save(name + '-url','postgresql://' + role + ':' + secret(name + '-password') + '@database:5432/profitguard');
}
// Only the JWKS reaches the API. The one-hour synthetic tokens are local developer fixtures.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve:'P-256' });
const kid = randomBytes(12).toString('hex');
for (const [user,subject] of [['owner','10000000-0000-4000-8000-000000000001'],['reviewer','10000000-0000-4000-8000-000000000002']]) {
  const token = await new SignJWT({ email:user + '@example.test',email_verified:true })
    .setProtectedHeader({ alg:'ES256',kid }).setSubject(subject).setIssuer('urn:profitguard:local:synthetic')
    .setAudience('authenticated').setExpirationTime('1h').sign(privateKey);
  save(user + '.token',token);
}
save('public-jwks',JSON.stringify({ keys:[{ ...publicKey.export({format:'jwk'}),kid,alg:'ES256' }] }));
process.stdout.write('Prepared synthetic credentials in ' + fileURLToPath(directory) + '\n');
