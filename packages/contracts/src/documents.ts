import { z } from 'zod';
import { comparisonResultSchema, healthSchema, invoiceSchema, manualDraftSchema, manualRequestSchema, mockSchema } from './schemas.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-2020-12' });
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const body = (name: string) => ({ 'application/json': { schema: ref(name) } });
const problem = z.strictObject({
  type: z.string(), title: z.string(), status: z.number().int().min(400).max(599),
  code: z.string(), traceId: z.string(), retryable: z.boolean(),
});
const error = (description: string) => ({
  description, content: { 'application/problem+json': { schema: ref('Problem') } },
});
const schemas = {
  Health: json(healthSchema), ManualRequest: json(manualRequestSchema),
  InitialManualDraft: json(manualDraftSchema), Problem: json(problem),
};
export const openapi = {
  openapi: '3.1.1', info: { title: 'ProfitGuard local API', version: '1.0.0' },
  paths: {
    '/api/v1/health': { get: {
      operationId: 'getHealth', 'x-implementation-status': 'implemented',
      responses: { '200': { description: 'Process is live', content: body('Health') } },
    } },
    '/api/v1/tenants/{tenantId}/documents': { post: {
      operationId: 'createManualDraft', 'x-implementation-status': 'planned',
      description: 'T04 manual entry. An active reviewer, admin or owner creates an empty reviewable revision.',
      security: [{ bearerAuth: [] }],
      parameters: [
        { in: 'path', name: 'tenantId', required: true, schema: { type: 'string', format: 'uuid' } },
        { in: 'header', name: 'Idempotency-Key', required: true, schema: { type: 'string', minLength: 1, maxLength: 128 } },
      ],
      requestBody: { required: true, content: body('ManualRequest') },
      responses: {
        '201': { description: 'Created initial draft synchronously', content: body('InitialManualDraft') },
        '200': { description: 'Same authorized key and payload replay the original document ID and first revision', content: body('InitialManualDraft') },
        '401': error('Verified session required'), '403': error('Reviewer role required'),
        '404': error('Workspace unavailable'), '409': error('Key already used with a different payload'),
        '422': error('Invalid draft request'),
      },
    } },
  },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } }, schemas },
};

export const artifacts = {
  'openapi.json': openapi,
  'comparison-result.schema.json': json(comparisonResultSchema),
  'purchase-invoice.schema.json': json(invoiceSchema),
  'mock-invoice.schema.json': json(mockSchema),
};
