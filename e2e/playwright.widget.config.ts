import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

/**
 * Phase 7 widget E2E: the widget on a third-party demo page (its own origin) talking to its own
 * API, through to the ticket in the dashboard inbox. Own ports, MySQL schema and Mongo, so it
 * never shares state or rate-limit counters with the web team's suite (playwright.config.ts).
 */
const CI = Boolean(process.env['CI']);
const API_URL = (process.env['E2E_API_URL'] ??= 'http://127.0.0.1:3310');
const WEB_URL = (process.env['E2E_WIDGET_WEB_URL'] ??= 'http://127.0.0.1:4311');
const DEMO_URL = (process.env['E2E_DEMO_URL'] ??= 'http://127.0.0.1:4320');
const MYSQL_DATABASE = (process.env['E2E_MYSQL_DATABASE'] ??= 'resolve_test_widget_e2e');
const MONGO_PORT = process.env['E2E_WIDGET_MONGO_PORT'] ?? '27219';
const MAIL_OUTBOX = (process.env['E2E_MAIL_OUTBOX'] ??= fileURLToPath(
  new URL('../.data/e2e-widget-mail-outbox.jsonl', import.meta.url),
));

export default defineConfig({
  testDir: './widget',
  // The dashboard is the Angular dev server: its first navigation compiles lazy chunks.
  timeout: 120_000,
  fullyParallel: false,
  forbidOnly: CI,
  retries: CI ? 2 : 0,
  workers: 1,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      name: 'mongo',
      command: 'node scripts/dev-mongo.mjs',
      cwd: '..',
      port: Number(MONGO_PORT),
      env: { DEV_MONGO_PORT: MONGO_PORT, DEV_MONGO_DBPATH: '.data/mongo-e2e-widget' },
      reuseExistingServer: !CI,
      timeout: 120_000,
    },
    {
      name: 'api',
      command: 'npx tsx apps/api/src/scripts/migrate.ts latest && npx tsx apps/api/src/main.ts',
      cwd: '..',
      url: `${API_URL}/health`,
      reuseExistingServer: !CI,
      timeout: 90_000,
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'warn',
        PORT: new URL(API_URL).port,
        MYSQL_DATABASE,
        TRUST_PROXY: 'true',
        MAIL_TRANSPORT: 'outbox',
        AUTH_RATE_LIMIT_SCALE: '50',
        MAIL_DAILY_BUDGET: '100000',
        MAIL_PRIORITY_RESERVE: '1000',
        MAIL_OUTBOX_PATH: MAIL_OUTBOX,
        APP_BASE_URL: WEB_URL,
        INBOUND_ADDRESS: 'support@resolve-e2e.test',
        MONGO_URI:
          process.env['MONGO_URI'] ??
          `mongodb://127.0.0.1:${MONGO_PORT}/resolve_e2e_widget?replicaSet=rs0&directConnection=true`,
        CORS_ORIGINS: WEB_URL,
        // Test-only AES key: identity-verification secrets are stored encrypted (FC7-M1 e2e).
        ENCRYPTION_KEYS: `e2e:${Buffer.alloc(32, 9).toString('base64')}`,
        // AI answers (ADR-0019): recorded chat answer, judge verdict and triage replayed by the
        // API's test-only provider (no live calls), and the operator switch that allows tenant AI.
        AI_REPLAY_CASSETTES: fileURLToPath(new URL('./fixtures/ai-replay-widget', import.meta.url)),
        AI_TENANT_ENABLE_ALLOWED: 'true',
      },
    },
    {
      name: 'web',
      command: `npm run start -w @resolve/web -- --port ${new URL(WEB_URL).port}`,
      cwd: '..',
      url: WEB_URL,
      reuseExistingServer: !CI,
      timeout: 180_000,
      env: { API_PROXY_TARGET: API_URL },
    },
    {
      name: 'demo',
      // The build fails when the bundle exceeds 50 kB gzip (apps/widget/scripts/build.mjs).
      command: 'npm run build -w @resolve/widget && npm run serve:demo -w @resolve/widget',
      cwd: '..',
      url: `${DEMO_URL}/`,
      reuseExistingServer: !CI,
      timeout: 60_000,
      // WIDGET_E2E=1 keeps the open-shadow-root test switch (stripped from production builds).
      env: { DEMO_PORT: new URL(DEMO_URL).port, WIDGET_API_URL: API_URL, WIDGET_E2E: '1' },
    },
  ],
});
