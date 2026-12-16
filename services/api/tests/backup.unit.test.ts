import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seal, unseal, verify } from '../scripts/backup.ts';

const key = randomBytes(32);
let folder = '';
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'profitguard-seal-')); });
afterEach(() => rm(folder, { recursive: true, force: true }));

async function read(path: string, secret = key, label = 'one/database') {
  const chunks: Buffer[] = [];
  let part;
  try {
    part = await unseal(path, secret, label, new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); } }));
  } catch (error) { return { error: (error as Error).message, used: chunks.length }; }
  return { part, text: Buffer.concat(chunks) };
}

describe('sealed backup parts', () => {
  it('gives back exactly what was sealed and hides it on disk', async () => {
    const path = join(folder, 'part'), content = Buffer.concat([Buffer.from('supplier name'), randomBytes(200_000)]);
    const part = await seal(Readable.from([content.subarray(0, 70_000), content.subarray(70_000)]), path, key, 'one/database');
    expect(part.bytes).toBe(content.length);
    expect((await readFile(path)).includes('supplier name')).toBe(false);
    expect(await read(path)).toEqual({ part, text: content });
  });

  it('seals an empty part', async () => {
    const path = join(folder, 'part');
    await seal(Readable.from([]), path, key, 'one/database');
    expect((await read(path)).text).toEqual(Buffer.alloc(0));
  });

  it('refuses a changed, shortened or foreign part before using any of it', async () => {
    const path = join(folder, 'part');
    await seal(Readable.from([randomBytes(200_000)]), path, key, 'one/database');
    const good = await readFile(path);
    expect((await read(path, randomBytes(32))).used).toBe(0);
    expect((await read(path, key, 'two/database')).used).toBe(0);
    const bad = [good.subarray(0, -1), good.subarray(0, 100_000), good.subarray(0, 20), Buffer.alloc(0), Buffer.concat([good, Buffer.from([0])])];
    for (const at of [0, 12, 100_000, good.length - 1]) {
      const copy = Buffer.from(good);
      copy[at]! ^= 1;
      bad.push(copy);
    }
    for (const content of bad) {
      await writeFile(path, content);
      expect(await read(path)).toEqual({ error: expect.stringContaining('damaged, was changed, or belongs'), used: 0 });
    }
  });

  it('keeps nothing when the source fails, even after it sent everything', async () => {
    const path = join(folder, 'part');
    const failed = new Promise<void>((_resolve, reject) => { setTimeout(() => reject(new Error('dump failed')), 50); });
    const sealed = seal(Readable.from(['half']), path, key, 'one/database', failed);
    await expect(sealed).rejects.toThrow('dump failed');
    expect(await readdir(folder)).toEqual([]);
  });

  it('never replaces an existing file', async () => {
    const path = join(folder, 'part');
    await writeFile(path, 'kept');
    await expect(seal(Readable.from(['new']), path, key, 'one/database')).rejects.toThrow('EEXIST');
    expect(await readFile(path, 'utf8')).toBe('kept');
    await expect(verify(path, key, 'one/database')).rejects.toThrow('damaged');
  });
});
