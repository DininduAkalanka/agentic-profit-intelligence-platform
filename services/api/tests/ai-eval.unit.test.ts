import { describe, expect, it } from 'vitest';
import { evalRun } from '../scripts/ai-eval.ts';

const image = 'profitguard-worker:eval';

describe('pnpm ai:eval', () => {
  it('runs the rules baseline with no network at all and no key', () => {
    const args = evalRun({ provider: 'rules', image });
    expect(args).toEqual(expect.arrayContaining(['--network', 'none', '--read-only', '--cap-drop', 'ALL']));
    expect(args.join(' ')).not.toMatch(/groq|secrets|ALLOW_LIVE_AI=true/);
    expect(args.slice(-4)).toEqual(['-m', 'profitguard.evaluation', '--provider', 'rules']);
  });

  it('runs the live comparison with every switch, the key mounted read-only and paid usage off', () => {
    const args = evalRun({ provider: 'groq', image, model: 'openai/gpt-oss-20b', keyPath: 'C:/keys/api-key' });
    const text = args.join(' ');
    expect(text).not.toContain('--network none');
    for (const env of ['AI_MODE=live', 'ALLOW_LIVE_AI=true', 'ALLOW_PAID_USAGE=false', 'GROQ_MODEL=openai/gpt-oss-20b',
      'GROQ_API_KEY_FILE=/run/secrets/groq-api-key', 'LANGSMITH_TRACING=false']) expect(args).toContain(env);
    expect(args).toContain('C:/keys/api-key:/run/secrets/groq-api-key:ro');
    expect(args.slice(-2)).toEqual(['--provider', 'groq']);
  });

  it('refuses another model or a live run without a key file path', () => {
    expect(() => evalRun({ provider: 'groq', image, model: 'llama-3.3-70b-versatile', keyPath: 'k' })).toThrow('openai/gpt-oss-20b');
    expect(() => evalRun({ provider: 'groq', image, model: 'openai/gpt-oss-120b' })).toThrow('key file');
  });
});
