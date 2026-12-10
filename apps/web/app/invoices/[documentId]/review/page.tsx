import InvoicePageFrame from '../../invoice-frame';

export const dynamic = 'force-dynamic';

export default async function ReviewPage({ params, searchParams }: {
  params: Promise<{ documentId: string }>;
  searchParams: Promise<{ workspace?: string | string[] }>;
}) {
  const [{ documentId }, { workspace }] = await Promise.all([params, searchParams]);
  return <InvoicePageFrame documentId={documentId} tenantId={typeof workspace === 'string' ? workspace : undefined} />;
}
