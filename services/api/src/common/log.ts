const identifier = /^[A-Za-z0-9_]{1,64}$/;
const safe = (value: unknown) => typeof value === 'string' && identifier.test(value) ? value : undefined;

// PostgreSQL's SQLSTATE when there is one, otherwise the library's own error code.
export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const { code, meta } = error as { code?: unknown; meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } };
  return safe(meta?.driverAdapterError?.cause?.originalCode) ?? safe(code);
}

// Messages, stacks, SQL and parameters can hold credentials or invoice contents. Only the class name and code are kept.
export function describe(error: unknown) {
  if (!error || typeof error !== 'object') return {};
  return { error: safe(error.constructor?.name), reason: errorCode(error) };
}

export function logEvent(event: string, fields: Record<string, unknown>) {
  console.error(JSON.stringify({ level: 'error', time: new Date().toISOString(), event, ...fields }));
}
