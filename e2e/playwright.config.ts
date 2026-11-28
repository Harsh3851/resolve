import { defineConfig, devices } from '@playwright/test';

const CI = Boolean(process.env['CI']);
const API_URL = process.env['E2E_API_URL'] ?? 'http://127.0.0.1:3000';
const WEB_URL = process.env['E2E_WEB_URL'] ?? 'http://127.0.0.1:4200';
/** E2E_EXTERNAL=1: test an already running stack (CI compose: nginx + API images); start nothing. */
const EXTERNAL = process.env['E2E_EXTERNAL'] === '1';

/**
 * Starts the local stack (dev mongod, API, Angular dev server) unless already running.
 * The API reads MySQL credentials from the environment or the gitignored repo-root .env.
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 2 : 0,
  ...(CI ? { workers: 2 } : {}),
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: EXTERNAL
    ? []
    : [
        {
          name: 'mongo',
          command: 'node scripts/dev-mongo.mjs',
          cwd: '..',
          port: 27018,
          reuseExistingServer: !CI,
          timeout: 120_000,
        },
        {
          name: 'api',
          command: 'npx tsx apps/api/src/main.ts',
          cwd: '..',
          url: `${API_URL}/health`,
          reuseExistingServer: !CI,
          timeout: 60_000,
          env: {
            NODE_ENV: 'test',
            LOG_LEVEL: 'warn',
            MONGO_URI:
              process.env['MONGO_URI'] ??
              'mongodb://127.0.0.1:27018/resolve_e2e?replicaSet=rs0&directConnection=true',
            CORS_ORIGINS: WEB_URL,
          },
        },
        {
          name: 'web',
          command: 'npm run start -w @resolve/web',
          cwd: '..',
          url: WEB_URL,
          reuseExistingServer: !CI,
          timeout: 180_000,
        },
      ],
});
