import type { z } from 'zod';
import type { packCreate } from '@profitguard/contracts/manual-review';
import type { Prisma } from '../generated/prisma/client.js';
import { failure } from '../tenancy/access.js';

type Tx = Prisma.TransactionClient;
type PackRow = { id: string; supplierId: string; productId: string; label: string; baseUnitsPerPack: string; version: number };

export async function createPack(tx: Tx, input: z.infer<typeof packCreate>): Promise<PackRow> {
  const { supplierId, productId, label, baseUnitsPerPack, evidence } = input;
  const [saved] = await tx.$queryRaw<{ outcome: number; id: string; version: number; amount: string }[]>`
    SELECT outcome, mapping_id AS id, mapping_version AS version, trim_scale(${baseUnitsPerPack}::text::numeric)::text AS amount
    FROM guard.approve_pack(${supplierId}::uuid,${productId}::uuid,${label}::text,${baseUnitsPerPack}::text::numeric,${evidence}::text)`;
  if (saved?.outcome === 403) throw failure(403, 'reviewer_required');
  if (saved?.outcome === 409) throw failure(409, 'pack_unchanged');
  if (saved?.outcome !== 201) throw failure(404, 'catalog_unavailable');
  return { id: saved.id, supplierId, productId, label, baseUnitsPerPack: saved.amount, version: saved.version };
}

export async function listPacks(tx: Tx, tenantId: string, supplierId?: string, after?: string) {
  const rows = await tx.$queryRaw<PackRow[]>`
    SELECT m.id, m.supplier_id AS "supplierId", m.product_id AS "productId", m.label,
           trim_scale(m.base_units_per_pack)::text AS "baseUnitsPerPack", m.version
    FROM public.unit_mappings m
    WHERE m.tenant_id = ${tenantId}::uuid AND (${supplierId ?? null}::uuid IS NULL OR m.supplier_id = ${supplierId ?? null}::uuid)
      AND (${after ?? null}::uuid IS NULL OR m.id > ${after ?? null}::uuid)
      AND NOT EXISTS (SELECT FROM public.unit_mappings n WHERE (n.tenant_id,n.supplier_id,n.product_id) = (m.tenant_id,m.supplier_id,m.product_id)
        AND guard.catalog_key(n.label) = guard.catalog_key(m.label) AND n.version > m.version)
    ORDER BY m.id LIMIT 101`;
  return { items: rows.slice(0, 100), nextCursor: rows.length > 100 ? rows[99]!.id : null };
}
