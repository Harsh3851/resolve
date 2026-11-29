import type { Express } from 'express';
import { createApp, type AppDeps } from '../../src/http/app.js';
import type { ReadinessCheck } from '../../src/infra/readiness.js';
import { createLogger } from '../../src/observability/logger.js';

export const silentLogger = createLogger('silent');

export function passingCheck(name: string): ReadinessCheck {
  return { name, check: () => Promise.resolve() };
}

export function failingCheck(
  name: string,
  message = 'connect ECONNREFUSED 10.0.0.7:3306',
): ReadinessCheck {
  return { name, check: () => Promise.reject(new Error(message)) };
}

export function buildTestApp(
  overrides: Partial<AppDeps> = {},
  config: Partial<AppDeps['config']> = {},
): Express {
  return createApp({
    logger: silentLogger,
    version: '9.9.9-test',
    readiness: [passingCheck('mysql'), passingCheck('mongo')],
    isDraining: () => false,
    ...overrides,
    config: {
      trustProxy: false,
      corsOrigins: ['http://localhost:4200'],
      rateLimit: { windowMs: 60_000, maxPerIp: 1_000 },
      readinessTimeoutMs: 500,
      ...config,
    },
  });
}

/** Test-only database name guard: integration suites must never touch a non-test schema. */
export function assertTestDatabase(name: string): void {
  // `<db>_test` or a per-team `<db>_test_<suffix>` schema (parallel suites must not share one).
  if (!/_test(_[a-z0-9]+)?$/.test(name)) {
    throw new Error(
      `Refusing to run integration tests against "${name}": name must end with _test or _test_<suffix>`,
    );
  }
}
