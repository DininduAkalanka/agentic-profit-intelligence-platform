import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { SignJWT } from 'jose';
import { createApp } from '../dist/app.js';
import { LocalSourceStore } from '../dist/sources/store.js';

// Only test-db.mjs supplies this temporary database URL and the run marker.
export async function runBrowser(root, databaseUrl, runId) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const issuer = 'urn:profitguard:' + runId;
  const audience = 'authenticated';
  const kid = randomUUID();
  const token = await new SignJWT({ email: 'browser@example.test', email_verified: true })
    .setProtectedHeader({ alg: 'ES256', kid }).setSubject(randomUUID())
    .setIssuer(issuer).setAudience(audience).setExpirationTime('5m').sign(privateKey);
  // Uploaded synthetic files go to a temporary folder that is removed afterwards.
  const sources = await mkdtemp(join(tmpdir(), 'profitguard-browser-sources-'));
  const api = await createApp({ databaseUrl, issuer, audience,
    jwks: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256' }] } }, new LocalSourceStore(sources));
  const webDir = join(root, 'apps/web');
  const next = createRequire(join(webDir, 'package.json'))('next');
  const web = next({ dev: false, dir: webDir, hostname: '127.0.0.1' });
  const handlePage = web.getRequestHandler();
  const server = createServer((request, response) => {
    response.setHeader('X-ProfitGuard-Test-Run', runId);
    if (request.url?.startsWith('/api/v1/')) api.getHttpServer().emit('request', request, response);
    else void handlePage(request, response);
  });
  try {
    await api.init();
    await api.getHttpAdapter().getInstance().ready();
    await web.prepare();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const cli = createRequire(join(root, 'package.json')).resolve('@playwright/test/cli');
    const child = spawn(process.execPath, [cli, 'test', 'manual-invoice.live.spec.ts', '--reporter=line',
      '--output', join(root, 'test-results', runId)], {
      cwd: root, windowsHide: true, stdio: 'inherit',
      env: { ...process.env, T04_COMPOSE_E2E: '', T04_LIVE_BROWSER: '1', T04_BROWSER_ORIGIN: origin,
        T04_BROWSER_RUN: runId, T04_BROWSER_TOKEN: token },
    });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error('Disposable browser verification failed');
  } finally {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await web.close();
    await api.close();
    await rm(sources, { recursive: true, force: true });
  }
}
