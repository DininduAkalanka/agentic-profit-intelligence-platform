import { describe, expect, it } from 'vitest';
import { retentionFromEnv } from '../src/sources/retention.js';

describe('file retention setting', () => {
  it('deletes nothing when no period is set', () => {
    expect(retentionFromEnv({})).toBeNull();
    expect(retentionFromEnv({ SOURCE_RETENTION_DAYS: '' })).toBeNull();
  });

  it('takes 1 to 3650 whole days and refuses anything else at startup', () => {
    expect(retentionFromEnv({ SOURCE_RETENTION_DAYS: '90' })).toEqual({ days: 90 });
    expect(retentionFromEnv({ SOURCE_RETENTION_DAYS: '1' })).toEqual({ days: 1 });
    expect(retentionFromEnv({ SOURCE_RETENTION_DAYS: '3650' })).toEqual({ days: 3650 });
    for (const bad of ['0', '3651', '-5', '90.5', '90d', ' 90', 'forever']) {
      expect(() => retentionFromEnv({ SOURCE_RETENTION_DAYS: bad }), bad).toThrow('SOURCE_RETENTION_DAYS must be 1 to 3650');
    }
  });
});
