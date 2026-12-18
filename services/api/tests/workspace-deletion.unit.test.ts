import { describe, expect, it } from 'vitest';
import { pendingScript, purgeScript, removeFilesCommand, workspaceId } from '../scripts/workspace-deletion.ts';

const ID = '0b7e4a52-1f0c-4d2a-9a51-3c6d2f1e8b40';

describe('workspace deletion tool', () => {
  it('accepts only a workspace id, before anything reaches the database or the file store', () => {
    expect(workspaceId(ID.toUpperCase())).toBe(ID);
    for (const bad of ['', 'all', ID + ' ', ID + "'; DROP TABLE organizations; --", '../' + ID, ID.slice(0, 35), '*', ID.replace(/-/g, '')]) {
      expect(() => workspaceId(bad), bad).toThrow('A workspace id is a UUID');
    }
  });

  it('removes only that workspace folder, without a network and without root', () => {
    const command = removeFilesCommand(ID);
    expect(command).toContain("cd objects && if [ -d '" + ID + "' ]");
    expect(command).toContain("rm -rf -- '" + ID + "'");
    expect(command).not.toMatch(/staging|\*|\.\./);
    expect(() => removeFilesCommand('../x')).toThrow('A workspace id is a UUID');
  });

  it('purges the rows and records the file count in one transaction', () => {
    const script = purgeScript(ID, 3);
    expect(script.indexOf('BEGIN;')).toBeLessThan(script.indexOf('guard.purge_workspace'));
    expect(script).toContain("SELECT guard.purge_workspace('" + ID + "'::uuid);");
    expect(script).toContain("UPDATE public.workspace_deletions SET files_deleted = 3 WHERE tenant_id = '" + ID + "'::uuid AND completed_at IS NOT NULL;");
    expect(script.trim().endsWith('COMMIT;')).toBe(true);
    for (const bad of [-1, 1.5, Number.NaN]) expect(() => purgeScript(ID, bad)).toThrow('file count');
  });

  it('checks the request is still pending before touching files', () => {
    expect(pendingScript(ID)).toContain("WHERE o.id = '" + ID + "'::uuid AND o.deletion_requested_at IS NOT NULL");
  });
});
