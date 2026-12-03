import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';

// Use Windows ACL utilities directly. The saved SDDL metadata contains only permissions.
export function protectWindowsDirectory(directory) {
  const system = join(process.env.SystemRoot,'System32');
  const run = (exe,args) => execFileSync(join(system,exe),args,{ encoding:'utf8',windowsHide:true });
  const owner = run('whoami.exe',['/user','/fo','csv','/nh']).match(/S-1-\d+(?:-\d+)+/i)?.[0];
  if (!owner) throw Error('Unable to identify the Windows user');
  const principals = [owner,'S-1-5-18','S-1-5-32-544'];
  const validSids = new Set([...principals,'SY','BA']);
  const report = join(dirname(directory),'.t03-acl-' + randomUUID());
  const names = readdirSync(directory);
  try {
    for (const path of [directory,...names.map(name => join(directory,name))]) {
      const rights = path === directory ? '(OI)(CI)F' : 'F';
      run('icacls.exe',[path,'/inheritance:r','/grant:r',...principals.map(sid => '*' + sid + ':' + rights)]);
      run('icacls.exe',[path,'/save',report,'/q']);
      const sddl = readFileSync(report,'utf16le').split(/\r?\n/).find(line => line.startsWith('D:'));
      const aces = [...(sddl ?? '').matchAll(/\(([^)]+)\)/g)].map(match => match[1].split(';'));
      if (!sddl?.startsWith('D:P') || aces.length !== principals.length ||
          aces.some(ace => ace[0] !== 'A' || !validSids.has(ace[5]))) {
        throw Error('Unexpected permission on local credential path ' + basename(path));
      }
    }
  } finally { if (existsSync(report)) unlinkSync(report); }
}
