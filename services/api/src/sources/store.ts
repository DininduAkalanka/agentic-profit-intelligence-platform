import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

// Where uploaded files are kept. The database holds only the opaque key; nothing here is served to a browser.
export interface SourceStore {
  put(tenantId: string, key: string, bytes: Uint8Array): Promise<void>;
  read(tenantId: string, key: string): Promise<Buffer>;
  remove(tenantId: string, key: string): Promise<void>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A private folder on the local machine, for synthetic files only until a scanner is chosen (docs/11).
export class LocalSourceStore implements SourceStore {
  constructor(private readonly root: string) {
    if (!isAbsolute(root)) throw new Error('SOURCE_STORAGE_DIR must be an absolute path');
  }

  // Write the whole file under a temporary name, flush it, then move it into place, so a reader never sees half a file.
  async put(tenantId: string, key: string, bytes: Uint8Array) {
    const target = this.path(tenantId, key);
    const staging = join(this.root, 'staging');
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await mkdir(join(this.root, 'objects', tenantId), { recursive: true, mode: 0o700 });
    const temporary = join(staging, randomUUID());
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  read(tenantId: string, key: string) {
    return readFile(this.path(tenantId, key));
  }

  remove(tenantId: string, key: string) {
    return rm(this.path(tenantId, key), { force: true });
  }

  private path(tenantId: string, key: string) {
    if (!uuid.test(tenantId) || !uuid.test(key)) throw new Error('Invalid source reference');
    return join(this.root, 'objects', tenantId, key);
  }
}

export function sourceStoreFromEnv(env: NodeJS.ProcessEnv): SourceStore | null {
  return env.SOURCE_STORAGE_DIR ? new LocalSourceStore(env.SOURCE_STORAGE_DIR) : null;
}
