import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dockerText } from './backup.ts';

// pnpm ai:eval --provider rules                                   offline baseline, no network
// pnpm ai:eval --provider groq [--model openai/gpt-oss-120b] [--key <file>]
// Compares a reader with the known answers of the synthetic invoice set (services/intelligence evaluation.py).
// The live run is the only place a model is called; the worker in Docker Compose still refuses live settings.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'];
const KEY_IN_CONTAINER = '/run/secrets/groq-api-key';
type Run = { provider: 'rules' | 'groq'; image: string; model?: string | undefined; keyPath?: string | undefined };

export function evalRun({ provider, image, model = MODELS[0], keyPath }: Run) {
  const locked = ['run', '--rm', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp',
    '--env', 'LANGSMITH_TRACING=false', '--env', 'LANGCHAIN_TRACING_V2=false'];
  const python = [image, '/home/worker/venv/bin/python', '-m', 'profitguard.evaluation', '--provider', provider];
  if (provider === 'rules') return [...locked, '--network', 'none', ...python];
  if (!model || !MODELS.includes(model)) throw new Error('--model must be ' + MODELS.join(' or '));
  if (!keyPath) throw new Error('A live run needs the Groq key file (--key)');
  // The key stays in its file: Docker mounts it read-only and nothing here reads or prints it.
  return [...locked, '--env', 'AI_MODE=live', '--env', 'ALLOW_LIVE_AI=true', '--env', 'ALLOW_PAID_USAGE=false',
    '--env', 'GROQ_MODEL=' + model, '--env', 'GROQ_API_KEY_FILE=' + KEY_IN_CONTAINER,
    '--volume', keyPath + ':' + KEY_IN_CONTAINER + ':ro', ...python];
}

async function main() {
  const { values } = parseArgs({ options: { provider: { type: 'string' }, model: { type: 'string' },
    key: { type: 'string', default: join(root, '.tools/groq/api-key') } } });
  const provider = values.provider;
  if (provider !== 'rules' && provider !== 'groq') throw new Error('Usage: pnpm ai:eval --provider rules|groq [--model name] [--key file]');
  const keyPath = provider === 'groq' ? resolve(values.key) : undefined;
  if (keyPath && !existsSync(keyPath)) throw new Error('No Groq key file at ' + keyPath + '. Save the key there first; never paste it into a chat.');
  const image = 'profitguard-worker:eval';
  await dockerText(['build', '--quiet', '--target', 'worker', '--tag', image, join(root, 'services/intelligence')]);
  const output = await dockerText(evalRun({ provider, image, model: values.model, keyPath }));
  const report = JSON.parse(output) as { documents: number; failed: number; stopped: string | null; calls: number;
    tokens: { input: number; output: number } | null; fields: { expected: number; correct: number; wrong: number; missed: number };
    lines: { expected: number; correct: number }; seconds: { median: number; max: number } | null };
  const folder = join(root, '.tools/ai-eval');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, new Date().toISOString().replace(/[-:]|\.\d+/g, '') + '-' + provider + '.json');
  writeFileSync(file, output + '\n');
  const { fields, lines } = report;
  process.stdout.write([
    `Reader: ${provider}${provider === 'groq' ? ' (' + (values.model ?? MODELS[0]) + ')' : ''}`,
    `Invoices: ${report.documents}, failed ${report.failed}${report.stopped ? ', stopped early: ' + report.stopped : ''}`,
    `Header fields: ${fields.correct}/${fields.expected} right, ${fields.wrong} wrong, ${fields.missed} left blank`,
    `Item lines: ${lines.correct}/${lines.expected} right`,
    `Model calls: ${report.calls}${report.tokens ? `, tokens in ${report.tokens.input}, out ${report.tokens.output}` : ''}`,
    report.seconds ? `Seconds per invoice: median ${report.seconds.median.toFixed(2)}, max ${report.seconds.max.toFixed(2)}` : '',
    'Full report: ' + file, '',
  ].join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => { process.stderr.write((error as Error).message + '\n'); process.exitCode = 1; });
}
