import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { proposal } from '../../packages/contracts/src/jobs.ts';
import { proposalVectors } from '../../packages/contracts/src/proposal-vectors.ts';

it('accepts every valid proposal vector and refuses every invalid one', () => {
  for (const vector of proposalVectors.valid) expect(proposal.safeParse(vector).success, JSON.stringify(vector)).toBe(true);
  for (const vector of proposalVectors.invalid) expect(proposal.safeParse(vector).success, JSON.stringify(vector).slice(0, 200)).toBe(false);
});

it('gives the Python worker the same vectors', () => {
  const copy = readFileSync(new URL('../../services/intelligence/tests/proposal-contract-v1.json', import.meta.url), 'utf8');
  expect(JSON.parse(copy)).toEqual(JSON.parse(JSON.stringify(proposalVectors)));
});
