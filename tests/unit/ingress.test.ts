import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// The browser calls the API on its own origin, port 3000, so that ingress must pass on every browser route
// in the contract, with its method, and nothing internal. Health checks are served on the API port only.
const config = readFileSync(new URL('../../infrastructure/docker/nginx.conf', import.meta.url), 'utf8');
const site = config.slice(config.indexOf('listen 3000;'), config.indexOf('listen 3001;'));
// Each block runs to the next location; blocks nest a limit_except block of their own.
const routes = site.split(/\n\s*location /).slice(1).map(block => {
  const [, kind = '', pattern] = /^(?:(~|\^~) )?(\S+) \{/.exec(block)!;
  return {
    kind,
    matches: (path: string) => kind === '~' ? new RegExp(pattern!).test(path) : path.startsWith(pattern!),
    denied: block.includes('return 404'),
    methods: /limit_except ([A-Z ]+) \{/.exec(block)?.[1]!.split(' ') ?? [],
    api: block.includes('$api_backend'),
  };
});
const contract = JSON.parse(readFileSync(new URL('../../packages/contracts/v1/openapi.json', import.meta.url), 'utf8')) as
  { paths: Record<string, Record<string, unknown>> };
const example = (path: string) => path.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000001');
// A matching ^~ prefix wins outright, then the first matching regular expression, then a plain prefix.
const route = (path: string) => ['^~', '~', ''].map(kind => routes.find(item => item.kind === kind && item.matches(path))).find(Boolean);

it('forwards every browser route in the contract to the API on the site origin', () => {
  const missing: string[] = [];
  for (const [path, operations] of Object.entries(contract.paths)) {
    if (path.startsWith('/api/v1/internal/') || path.startsWith('/api/v1/health')) continue;
    for (const method of Object.keys(operations).map(name => name.toUpperCase())) {
      const found = route(example(path));
      if (!found?.api || found.denied || !found.methods.includes(method)) missing.push(method + ' ' + path);
    }
  }
  expect(missing).toEqual([]);
});

it('never serves the worker protocol on the site origin', () => {
  for (const path of Object.keys(contract.paths).filter(path => path.startsWith('/api/v1/internal/'))) {
    expect(route(example(path))?.denied, path).toBe(true);
  }
});
