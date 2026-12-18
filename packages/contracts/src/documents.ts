import { z } from 'zod';
import { comparisonResultSchema, healthSchema, invoiceSchema, manualDraftSchema, manualRequestSchema, mockSchema, readinessSchema } from './schemas.ts';

import { tenantSchemas } from './tenancy.ts';
import { importError, reviewSchemas } from './manual-review.ts';
import { dashboardSchemas } from './dashboard.ts';
import { priceSchemas } from './prices.ts';
import { maxSourceBytes, sourceSchemas, sourceTypes } from './sources.ts';
import { jobSchemas } from './jobs.ts';
const operations = { ...tenantSchemas, ...reviewSchemas, ...priceSchemas, ...dashboardSchemas, ...sourceSchemas, ...jobSchemas };

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-2020-12' });
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const body = (name: string) => ({ 'application/json': { schema: ref(name) } });
const problem = z.strictObject({
  type: z.string(), title: z.string(), status: z.number().int().min(400).max(599),
  code: z.string(), traceId: z.string(), retryable: z.boolean(),
  errors: z.array(importError).max(100).optional(),
});
const error = (description: string) => ({
  description, content: { 'application/problem+json': { schema: ref('Problem') } },
});
const bodyErrors = { '400': error('Malformed JSON'), '413': error('Request body too large'), '415': error('Unsupported content type') };
const serverError = { '500': error('Unexpected fault. Retrying will not help') };
const schemas = {
  ...Object.fromEntries(Object.entries(operations).map(([name, schema]) => [name,json(schema)])),
  Health: json(healthSchema), Readiness: json(readinessSchema), ManualRequest: json(manualRequestSchema),
  InitialManualDraft: json(manualDraftSchema), Problem: json(problem),
};
const tenantParam = { in: 'path', name: 'tenantId', required: true, schema: { type: 'string', format: 'uuid' } };
const memberParam = { ...tenantParam, name: 'memberId' };
const invitationParam = { ...tenantParam, name: 'invitationId' };
const documentParam = { ...tenantParam, name: 'id' };
const idempotencyParam = { in: 'header', name: 'Idempotency-Key', required: true, schema: { type: 'string', format: 'uuid' } };
const afterParam = { in: 'query', name: 'after', schema: { type: 'string', format: 'uuid' } };
function protectedOperation(operationId: string, output: keyof typeof operations, status: string,
  parameters: object[] = [], input?: keyof typeof operations) {
  return { operationId, 'x-implementation-status': 'implemented', security: [{ bearerAuth: [] }], parameters,
    ...(input ? { requestBody: { required: true, content: body(input) } } : {}),
    responses: { [status]: { description: 'Success', content: body(output) }, '401': error('Verified session required'),
      '403': error('Role denied'), '404': error('Resource unavailable'), '409': error('Conflicting state, revision, or request'),
      '422': error('Invalid request'), ...(input ? bodyErrors : {}), ...serverError, '503': error('Dependency unavailable') } };
}
const priceFilters = [afterParam,
  ...['supplierId','productId'].map(name => ({ in: 'query', name, schema: { type: 'string', format: 'uuid' } })),
  { in: 'query', name: 'currency', schema: { type: 'string', enum: ['USD','LKR'] } },
  ...['from','to'].map(name => ({ in: 'query', name, schema: { type: 'string', format: 'date' } }))];
const created = { 'application/json': { schema: { oneOf: [ref('InitialManualDraft'), ref('InvoiceImport')] } } };
// The worker protocol (docs/16). The public ingress refuses these paths; without a worker secret the API answers 404.
function internalPaths() {
  const jobParam = { ...tenantParam, name: 'id' };
  const operation = (operationId: string, description: string, output: keyof typeof operations | null, input?: keyof typeof operations) => ({
    post: { operationId, description, tags: ['internal'], 'x-implementation-status': 'implemented', security: [{ workerAuth: [] }],
      parameters: operationId === 'claimJob' ? [] : [jobParam],
      ...(input ? { requestBody: { required: true, content: body(input) } } : {}),
      responses: { '200': output ? { description: 'Success', content: body(output) }
        : { description: 'The file bytes', content: { 'application/octet-stream': { schema: { type: 'string', contentMediaType: 'application/octet-stream' } } } },
      '401': error('Worker secret required'), '404': error('Worker routes not configured'),
      '409': error('Lease lost, or operation ID reused with another payload'), '422': error('Invalid request'), ...serverError,
      '503': error('Dependency unavailable') } } });
  return {
    '/api/v1/internal/jobs/claim': operation('claimJob', 'Lease the next job whose file was scanned clean, or return null.', 'ClaimResult'),
    '/api/v1/internal/jobs/{id}/heartbeat': operation('renewJobLease', 'Extend a current lease.', 'LeaseRenewal', 'LeaseInput'),
    '/api/v1/internal/jobs/{id}/source': operation('readJobSource', 'Read the leased job\'s file.', null, 'LeaseInput'),
    '/api/v1/internal/jobs/{id}/reserve': operation('reserveModelTokens', 'Reserve tokens before one model call. A refusal ends the lease and parks the job as quota_blocked.', 'TokenAllowance', 'TokenReservation'),
    '/api/v1/internal/jobs/{id}/result': operation('completeJob', 'Record a proposed draft for review. Catalog links must be null.', 'JobOutcome', 'JobResult'),
    '/api/v1/internal/jobs/{id}/failure': operation('failJob', 'Record a failure; a retryable one is queued again while an attempt remains.', 'JobOutcome', 'JobFailure'),
  };
}

export const openapi = {
  openapi: '3.1.1', info: { title: 'ProfitGuard local API', version: '1.0.0' },
  paths: {
    '/api/v1/tenants': { get: protectedOperation('listWorkspaces','WorkspacePage','200',[afterParam]),
      post: protectedOperation('createWorkspace','CreatedWorkspace','201',[],'WorkspaceInput') },
    '/api/v1/tenants/{tenantId}/invitations': {
      get: protectedOperation('listInvitations','InvitationPage','200',[tenantParam,afterParam]),
      post: protectedOperation('inviteMember','IssuedInvitation','201',[tenantParam],'InvitationInput'),
    },
    '/api/v1/tenants/{tenantId}/invitations/{invitationId}/revoke': { post: protectedOperation('revokeInvitation','RevokedInvitation','200',[tenantParam,invitationParam]) },
    '/api/v1/invitations/accept': { post: protectedOperation('acceptInvitation','AcceptedMembership','200',[],'AcceptInvitation') },
    '/api/v1/tenants/{tenantId}/deletion': { post: protectedOperation('requestWorkspaceDeletion','WorkspaceDeletion','202',[tenantParam],'WorkspaceDeletionInput') },
    '/api/v1/tenants/{tenantId}/members': { get: protectedOperation('listMembers','MemberPage','200',[tenantParam,afterParam]) },
    '/api/v1/tenants/{tenantId}/members/{memberId}': { patch: protectedOperation('changeMember','ChangedMember','200',[tenantParam,memberParam],'ChangeMember') },
    '/api/v1/tenants/{tenantId}/suppliers': {
      get: protectedOperation('listSuppliers','SupplierPage','200',[tenantParam,afterParam]),
      post: protectedOperation('createSupplier','SupplierResult','201',[tenantParam],'SupplierCreate'),
    },
    '/api/v1/tenants/{tenantId}/products': {
      get: protectedOperation('listProducts','ProductPage','200',[tenantParam,afterParam]),
      post: protectedOperation('createProduct','ProductResult','201',[tenantParam],'ProductCreate'),
    },
    '/api/v1/tenants/{tenantId}/unit-mappings': {
      get: { ...protectedOperation('listPackSizes','PackSizePage','200',[tenantParam,afterParam,{ ...afterParam, name: 'supplierId' }]),
        description: 'The latest version of each pack size.' },
      post: { ...protectedOperation('createPackSize','PackSize','201',[tenantParam],'PackSizeCreate'),
        description: 'Reviewer. Repeating the supplier, product and label with another amount adds a version. The amount is in the product base unit.' },
    },
    '/api/v1/tenants/{tenantId}/exports/invoices': { get: {
      operationId: 'exportApprovedInvoices', 'x-implementation-status': 'implemented', security: [{ bearerAuth: [] }],
      description: 'Owner/admin. One audited page of active approved revisions ordered by document ID. Each request reads a fresh snapshot.',
      parameters: [tenantParam, afterParam, { in: 'query', name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100, default: 100 } }],
      responses: {
        '200': { description: 'UTF-8 CSV with CRLF line endings. Columns in order: document_id, approved_revision, invoice_number, invoice_date, supplier, currency, total. The invoice number and stated total come from the active approved snapshot. Total preserves the source decimal text and currency. Text fields are CSV-escaped and spreadsheet formula prefixes are neutralized. An empty page contains the header only.',
          headers: { 'X-Next-Cursor': { description: 'Present when another page is available. Supply as after.', schema: { type: 'string', format: 'uuid' } } },
          content: { 'text/csv': { schema: { type: 'string' } } } },
        '401': error('Verified session required'), '403': error('Owner or admin required'), '404': error('Workspace unavailable'),
        '422': error('Invalid page request'), ...serverError, '503': error('Dependency unavailable'),
      },
    } },
    '/api/v1/health': { get: {
      operationId: 'getHealth', 'x-implementation-status': 'implemented',
      responses: { '200': { description: 'Process is live', content: body('Health') } },
    } },
    '/api/v1/health/ready': { get: {
      operationId: 'getReadiness', 'x-implementation-status': 'implemented',
      description: 'Checks that the API can reach its database with the restricted role. Results are shared for up to one second.',
      responses: { '200': { description: 'Ready for tenant requests', content: body('Readiness') }, '503': error('Database unavailable or not configured') },
    } },
    '/api/v1/tenants/{tenantId}/documents': {
      get: protectedOperation('listManualDocuments','ManualPage','200',[tenantParam,afterParam]),
      post: {
      operationId: 'createManualDraft', 'x-implementation-status': 'implemented',
      description: 'An active reviewer, admin or owner creates an empty reviewable revision from JSON, or one draft for each invoice in a CSV file. '
        + 'A CSV file holds at most 2 MiB and 2,000 rows. It is read once and not kept. One error rejects the whole file, and the problem lists up to 100 errors by row. '
        + 'A PDF, PNG or JPEG invoice file of at most 10 MiB is checked, kept in private storage and accepted with an empty draft and a job. '
        + 'The file waits for a virus scan before anything reads it. The server accepts files only when private storage is configured.',
      security: [{ bearerAuth: [] }],
      parameters: [tenantParam, idempotencyParam, { in: 'query', name: 'repeat', required: false, description: 'Import a CSV file that was imported before.', schema: { type: 'string', enum: ['true'] } }],
      requestBody: { required: true, content: { ...body('ManualRequest'), 'text/csv': { schema: { type: 'string', maxLength: 2097152 } },
        ...Object.fromEntries(sourceTypes.map(type => [type, { schema: { type: 'string', contentMediaType: type, maxLength: maxSourceBytes } }])) } },
      responses: {
        '201': { description: 'Created synchronously: the initial draft, or the drafts from a CSV file', content: created },
        '200': { description: 'Same authorized key and payload replay the original result', content: created },
        '202': { description: 'Invoice file accepted and waiting for a virus scan. The same key and file return the same document and job', content: body('SourceReceipt') },
        '401': error('Verified session required'), '403': error('Reviewer role required'),
        '404': error('Workspace unavailable'), '409': error('Key already used with a different payload, or CSV file already imported'),
        '422': error('Invalid draft request, CSV file or invoice file'), ...bodyErrors, ...serverError,
        '503': error('Dependency unavailable, or file uploads not configured (source_storage_unavailable)'),
      },
    } },
    ...internalPaths(),
    '/api/v1/tenants/{tenantId}/documents/{id}/draft': {
      get: protectedOperation('readManualDraft','ManualRecord','200',[tenantParam,documentParam]),
      put: protectedOperation('saveManualDraft','ManualRecord','200',[tenantParam,documentParam],'DraftSave'),
    },
    '/api/v1/tenants/{tenantId}/documents/{id}/approve': {
      post: protectedOperation('approveManualDraft','ManualRecord','200',[tenantParam,documentParam,idempotencyParam],'InvoiceDecision'),
    },
    '/api/v1/tenants/{tenantId}/documents/{id}/reject': {
      post: protectedOperation('rejectManualDraft','ManualRecord','200',[tenantParam,documentParam,idempotencyParam],'InvoiceDecision'),
    },
    '/api/v1/tenants/{tenantId}/documents/{id}/distinct': {
      post: protectedOperation('markInvoiceDistinct','ManualRecord','200',[tenantParam,documentParam,idempotencyParam],'DistinctInvoice'),
    },
    '/api/v1/tenants/{tenantId}/price-observations': {
      get: protectedOperation('listPriceObservations','PriceObservationPage','200',[tenantParam,...priceFilters]),
    },
    '/api/v1/tenants/{tenantId}/dashboard': {
      get: protectedOperation('readDashboard','Dashboard','200',[tenantParam,
        ...priceFilters.filter(({ name }) => ['supplierId','from','to'].includes(name))]),
    },
    '/api/v1/tenants/{tenantId}/alerts': {
      get: protectedOperation('listAlerts','PriceAlertPage','200',[tenantParam,...priceFilters,
        { in: 'query', name: 'status', schema: { type: 'string', enum: ['open','acknowledged','dismissed'] } },
        { in: 'query', name: 'type', schema: { type: 'string', enum: ['price_increase'] } }]),
    },
    '/api/v1/tenants/{tenantId}/alerts/{id}': {
      patch: protectedOperation('decideAlert','PriceAlert','200',[tenantParam,documentParam],'AlertDecision'),
    },
    '/api/v1/tenants/{tenantId}/invoices/{id}/amend': {
      post: protectedOperation('amendInvoice','ManualRecord','200',[tenantParam,documentParam,idempotencyParam],'InvoiceAmendment'),
    },
  },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' },
    workerAuth: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'Worker <secret>. Internal network only.' } }, schemas },
};

export const artifacts = {
  'openapi.json': openapi,
  'comparison-result.schema.json': json(comparisonResultSchema),
  'purchase-invoice.schema.json': json(invoiceSchema),
  'mock-invoice.schema.json': json(mockSchema),
};
