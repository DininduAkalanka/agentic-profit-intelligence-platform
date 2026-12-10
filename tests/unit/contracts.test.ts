import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { Validator } from '@seriousme/openapi-schema-validator';
import { expect, it } from 'vitest';
import { artifacts, openapi } from '../../packages/contracts/src/documents.ts';
import { comparePurchases } from '../../packages/financial-domain/src/index.ts';
import { manualRequestSchema, manualDraftSchema } from '../../packages/contracts/src/schemas.ts';

const ajv = new Ajv2020();
addFormats(ajv);

it('matches the checked-in v1 JSON Schemas and OpenAPI contract', () => {
  for (const [file, value] of Object.entries(artifacts)) {
    expect(JSON.parse(readFileSync('packages/contracts/v1/' + file, 'utf8'))).toEqual(value);
  }
});

it('validates the entire 3.1 document with its bundled official meta-schema', async () => {
  const result = await new Validator().validate(openapi);
  expect(result.errors).toBeUndefined();
  expect(result.valid).toBe(true);
  const schemas = openapi.components.schemas;
  for (const schema of Object.values(schemas)) expect(ajv.validateSchema(schema)).toBe(true);
});

it('validates the purchase fixture and rejects numeric money and extra identity fields', () => {
  const validate = ajv.compile(artifacts['purchase-invoice.schema.json']);
  const example = JSON.parse(readFileSync('tests/fixtures/purchase-invoice.v1.json', 'utf8'));
  expect(validate(example)).toBe(true);
  expect(validate({ ...example, total: 20 })).toBe(false);
  expect(validate({ ...example, tenant: 'foreign' })).toBe(false);
});

it('validates success and review responses from the actual finance package', () => {
  const example = JSON.parse(readFileSync('tests/fixtures/purchase-invoice.v1.json', 'utf8'));
  const next = { ...example, date: '2026-11-03', revisionId: '00000000-0000-4000-8000-000000000011' };
  const lineId = example.lines[0].id;
  const validate = ajv.compile(artifacts['comparison-result.schema.json']);
  expect(validate(comparePurchases(example, lineId, next, lineId))).toBe(true);
  expect(validate(comparePurchases(null, lineId, next, lineId))).toBe(true);
  expect(validate({ reason: null, comparison: null })).toBe(false);
});

it('validates the same positive and negative mock vectors as Python', () => {
  const vectors = JSON.parse(readFileSync('services/intelligence/tests/mock-contract-v1.json', 'utf8'));
  const validate = ajv.compile(artifacts['mock-invoice.schema.json']);
  for (const payload of vectors.valid) expect(validate(payload)).toBe(true);
  for (const payload of vectors.invalid) expect(validate(payload)).toBe(false);
});

it('defines a protected manual request and first revision with replay semantics', () => {
  const post = openapi.paths['/api/v1/tenants/{tenantId}/documents'].post;
  expect(post['x-implementation-status']).toBe('implemented');
  expect(post.security).toEqual([{ bearerAuth: [] }]);
  expect(post.parameters.some(p => p.name === 'Idempotency-Key' && p.required)).toBe(true);
  expect(Object.keys(post.responses)).toEqual(expect.arrayContaining(['201','200','409','401','403','404','422']));
  expect(manualRequestSchema.safeParse({ mode: 'manual', tenantId: 'spoof' }).success).toBe(false);
  expect(manualRequestSchema.safeParse({ mode: 'manual' }).success).toBe(true);
  const result = { state: 'needs_review', revision: 1, documentId: '00000000-0000-4000-8000-000000000010' };
  expect(manualDraftSchema.safeParse(result).success).toBe(true);
  expect(manualDraftSchema.safeParse({ ...result, revision: 0 }).success).toBe(false);
});
