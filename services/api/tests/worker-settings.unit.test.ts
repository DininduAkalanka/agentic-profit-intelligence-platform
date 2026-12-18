import { describe, expect, it } from 'vitest';
import { tokenAllowance, workerSecretFromEnv } from '../src/jobs/worker.js';

describe('model token allowance setting', () => {
  it('means no model calls at all when it is unset or empty', () => {
    expect(tokenAllowance(undefined)).toBe(0);
    expect(tokenAllowance('')).toBe(0);
    expect(workerSecretFromEnv({})).toEqual({ hash: null, tokensPerWorkspaceDay: 0 });
  });

  it('takes a whole number of tokens and refuses anything else at startup', () => {
    expect(tokenAllowance('0')).toBe(0);
    expect(tokenAllowance('50000')).toBe(50_000);
    for (const bad of ['-1', '1.5', '1e6', 'unlimited', ' 100', '1000000000']) {
      expect(() => tokenAllowance(bad), bad).toThrow('MODEL_TOKENS_PER_WORKSPACE_DAY');
    }
  });
});
