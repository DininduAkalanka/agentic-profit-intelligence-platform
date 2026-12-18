// Pieces of `pnpm workspace:delete` that decide what runs. They only build text; the command runs it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The id goes into SQL and a shell command, so nothing but a UUID gets past this point.
export function workspaceId(text: string) {
  const id = text.toLowerCase();
  if (!UUID.test(id)) throw new Error('A workspace id is a UUID, such as 0b7e4a52-1f0c-4d2a-9a51-3c6d2f1e8b40');
  return id;
}

// Requests waiting for a purge, oldest first.
export const LIST_SCRIPT = `SELECT tenant_id || ' requested ' || to_char(requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
FROM public.workspace_deletions WHERE completed_at IS NULL ORDER BY requested_at;`;

export const pendingScript = (text: string) => `SELECT count(*) FROM public.organizations o
WHERE o.id = '${workspaceId(text)}'::uuid AND o.deletion_requested_at IS NOT NULL;`;

// Prints how many files were removed. Only the workspace's own folder: staging holds unfinished uploads under random names.
export function removeFilesCommand(text: string) {
  const id = workspaceId(text);
  return `if [ ! -d objects ]; then echo 0; exit 0; fi; cd objects && if [ -d '${id}' ]; then find '${id}' -type f | wc -l; rm -rf -- '${id}'; else echo 0; fi`;
}

// The rows go in one transaction; the file count is recorded with them, so a failed purge records nothing.
export function purgeScript(text: string, files: number) {
  const id = workspaceId(text);
  if (!Number.isInteger(files) || files < 0) throw new Error('The file count must be a whole number of at least 0');
  return `BEGIN;
SELECT guard.purge_workspace('${id}'::uuid);
UPDATE public.workspace_deletions SET files_deleted = ${files} WHERE tenant_id = '${id}'::uuid AND completed_at IS NOT NULL;
COMMIT;`;
}
