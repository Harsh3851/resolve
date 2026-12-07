import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const CI = Boolean(process.env['CI']);
/**
 * E2E gets its own API and web dev server (ports 3210/4210) so runs never reuse a dev API whose
 * in-memory rate-limit counters (ADR-0012) are already partly used, and mail goes to its own
 * outbox file that the tests read.
 */
const API_URL = process.env['E2E_API_URL'] ?? 'http://127.0.0.1:3210';
const WEB_URL = process.env['E2E_WEB_URL'] ?? 'http://127.0.0.1:4210';
/** Private MySQL schema and Mongo instance for the web E2E team (never the shared dev data). */
const MYSQL_DATABASE = process.env['E2E_MYSQL_DATABASE'] ?? 'resolve_test_web';
const MONGO_PORT = process.env['E2E_MONGO_PORT'] ?? '27218';
const MAIL_OUTBOX =
  process.env['E2E_MAIL_OUTBOX'] ??
  fileURLToPath(new URL('../.data/e2e-mail-outbox.jsonl', import.meta.url));
/** E2E_EXTERNAL=1: test an already running stack (CI compose: nginx + API images); start nothing. */
const EXTERNAL = process.env['E2E_EXTERNAL'] === '1';

/**
 * Starts the local stack (dev mongod, API, Angular dev server) unless already running.
 * The API reads MySQL credentials from the environment or the gitignored repo-root .env.
 */
export default defineConfig({
  testDir: './tests',
  // Loads the app once on the dev server before the first test (see warm-dev-server.ts).
  globalSetup: './tests/support/warm-dev-server.ts',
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
          port: Number(MONGO_PORT),
          env: { DEV_MONGO_PORT: MONGO_PORT, DEV_MONGO_DBPATH: '.data/mongo-e2e-web' },
          reuseExistingServer: !CI,
          timeout: 120_000,
        },
        {
          name: 'api',
          // Migrations first: e2e drives the real MySQL schema.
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
            // Each test simulates its own client address (X-Forwarded-For) so the per-IP auth
            // limits do not couple tests; the rate-limit tests pin one address on purpose.
            TRUST_PROXY: 'true',
            MAIL_TRANSPORT: 'outbox',
            // Test-only switches from the backend: scaled auth limits (and stream opens per user:
            // a worker's tests share one account and every page load opens its stream) and a
            // mail budget large enough for repeated local runs against the same database.
            AUTH_RATE_LIMIT_SCALE: '50',
            MAIL_DAILY_BUDGET: '100000',
            MAIL_PRIORITY_RESERVE: '1000',
            MAIL_OUTBOX_PATH: MAIL_OUTBOX,
            APP_BASE_URL: WEB_URL,
            // Shared support inbox for plus-addressed channel addresses (IMAP stays off in e2e).
            INBOUND_ADDRESS: 'support@resolve-e2e.test',
            // AI: recorded model output replayed by the API's test-only provider (no live calls).
            // triage.json is a recorded triage; draft.json a recorded draft with its source
            // numbers mapped to the e2e help article plus one unsupported promise, so the
            // review gate always has something to check.
            AI_REPLAY_CASSETTES: fileURLToPath(new URL('./fixtures/ai-replay', import.meta.url)),
            // Test-only AES key for encrypted secrets (tool signing secrets, Mailgun keys); the
            // bytes spell "e2e-test-only-key-not-a-secret!!". Never used outside e2e.
            ENCRYPTION_KEYS: 'e2e:ZTJlLXRlc3Qtb25seS1rZXktbm90LWEtc2VjcmV0ISE=',
            MONGO_URI:
              process.env['MONGO_URI'] ??
              `mongodb://127.0.0.1:${MONGO_PORT}/resolve_e2e_web?replicaSet=rs0&directConnection=true`,
            CORS_ORIGINS: WEB_URL,
            // The live demo (off by default in every real environment) runs for real in e2e;
            // each test has its own client address, and the daily cap is lifted for reruns.
            DEMO_ENABLED: 'true',
            DEMO_DAILY_CREATIONS: '100000',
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
      ],
});
