import { createApp } from './app.js';

async function main() {
  const app = await createApp();
  app.enableShutdownHooks();
  const host = process.env.HOST ?? '127.0.0.1';
  await app.listen(3001, host);
}

main().catch(() => {
  console.error('Unable to start the local API.');
  process.exitCode = 1;
});
