// The export API sends approved invoices in pages, each starting with the same header row.
export function joinCsvPages(pages: string[]) {
  let header: string | null = null;
  const rows: string[] = [];
  for (const page of pages) {
    const lines = page.split('\r\n').filter(line => line !== '');
    const [first, ...rest] = lines;
    if (first === undefined) continue;
    if (header === null) header = first;
    else if (first !== header) throw new Error('Export pages have different columns');
    rows.push(...rest);
  }
  return { csv: [header ?? '', ...rows].join('\r\n') + '\r\n', rows: rows.length };
}

// approved-invoices-corner-cafe-2026-12-19.csv: the workspace in plain letters and the local day.
export function exportFileName(workspace: string, now: Date) {
  const slug = workspace.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part, index) => String(part).padStart(index ? 2 : 4, '0')).join('-');
  return ['approved-invoices', slug, day].filter(Boolean).join('-') + '.csv';
}
