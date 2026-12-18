import { createApp } from './app.js';
import { describe, logEvent } from './common/log.js';
import { settingsFromEnv } from './tenancy/access.js';
import { sourceStoreFromEnv } from './sources/store.js';
import { workerSecretFromEnv } from './jobs/worker.js';
import { clamdFromEnv } from './scans/clamd.js';
import { scanSettingsFromEnv } from './scans/scanner.js';
import { retentionFromEnv } from './sources/retention.js';

async function main() {
  const app = await createApp(settingsFromEnv(process.env), sourceStoreFromEnv(process.env), workerSecretFromEnv(process.env),
    scanSettingsFromEnv(process.env, clamdFromEnv(process.env)), retentionFromEnv(process.env));
  app.enableShutdownHooks();
  const host = process.env.HOST ?? '127.0.0.1';
  await app.listen(3001, host);
}

main().catch((error: unknown) => {
  logEvent('startup_failed', describe(error));
  process.exitCode = 1;
});
