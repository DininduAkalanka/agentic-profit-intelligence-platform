import { defineConfig, devices } from '@playwright/test';

// Runs the browser tests in every major browser and on phone and tablet sizes, against a stack that is
// already running (no server is started here). Default origin: the local Docker ingress.
//   BROWSER_CHECK_ORIGIN=http://127.0.0.1:3000 pnpm test:browsers
// The installed Chrome and Edge are used where present; Firefox and WebKit come from `playwright install`.
const origin = process.env.BROWSER_CHECK_ORIGIN ?? 'http://127.0.0.1:3000';
if (!/^http:\/\/(127\.0\.0\.1|localhost):[1-9][0-9]{0,4}$/.test(origin)) throw new Error('Local origin only');

// In WebKit, Playwright's request interceptor shows no body for a file the page sends, so these two mocked
// tests cannot see the bytes there. The live-stack test uploads a real file in WebKit and checks every byte arrived.
const webkit = { grepInvert: /a CSV file shows its errors|an invoice file is checked, retried/ };

export default defineConfig({
  testDir: './tests',
  testMatch: ['e2e/website.spec.ts', 'e2e/home.spec.ts', 'e2e/manual-invoice.spec.ts', 'browsers/*.spec.ts'],
  outputDir: 'test-results/browsers',
  fullyParallel: false,
  workers: 2,
  retries: 0,
  timeout: 60_000,
  reporter: [['list'], ['json', { outputFile: 'test-results/browsers/report.json' }]],
  use: { baseURL: origin, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
    { name: 'edge', use: { ...devices['Desktop Edge'], channel: 'msedge' } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'safari-webkit', ...webkit, use: { ...devices['Desktop Safari'] } },
    { name: 'android-pixel-7', use: { ...devices['Pixel 7'] } },
    { name: 'iphone-15', ...webkit, use: { ...devices['iPhone 15'] } },
    { name: 'ipad-pro-11', ...webkit, use: { ...devices['iPad Pro 11'] } },
  ],
});
