import { defineConfig } from '@playwright/test';

const useCompose = process.env.T04_COMPOSE_E2E === '1';

export default defineConfig({
  testDir: './tests/e2e',
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:3000', browserName: 'chromium' },
  ...(useCompose || process.env.T04_BROWSER_ORIGIN ? {} : { webServer: {
    command: 'pnpm --filter @profitguard/web start',
    url: 'http://127.0.0.1:3000',
    reuseExistingServer: false,
    timeout: 60_000,
    env: { NEXT_TELEMETRY_DISABLED: '1' },
  } }),
});
