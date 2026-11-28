import { describe, expect, it } from 'vitest';
import { apiErrorSchema, healthResponseSchema, readinessResponseSchema } from '../src/index.js';

describe('healthResponseSchema', () => {
  it('accepts a valid liveness payload', () => {
    const parsed = healthResponseSchema.parse({
      status: 'ok',
      service: 'resolve-api',
      version: '0.1.0',
      uptimeSeconds: 1.5,
      time: new Date().toISOString(),
    });
    expect(parsed.status).toBe('ok');
  });

  it('rejects a non-ok status and a non-ISO time', () => {
    const result = healthResponseSchema.safeParse({
      status: 'degraded',
      service: 'resolve-api',
      version: '0.1.0',
      uptimeSeconds: 1,
      time: 'yesterday',
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual(['status', 'time']);
  });

  it('rejects negative uptime', () => {
    expect(
      healthResponseSchema.safeParse({
        status: 'ok',
        service: 's',
        version: 'v',
        uptimeSeconds: -1,
        time: new Date().toISOString(),
      }).success,
    ).toBe(false);
  });
});

describe('readinessResponseSchema', () => {
  it('accepts per-dependency checks', () => {
    expect(
      readinessResponseSchema.parse({
        status: 'not_ready',
        checks: {
          mysql: { status: 'down', latencyMs: 2000 },
          mongo: { status: 'up', latencyMs: 3 },
        },
      }).checks['mysql']?.status,
    ).toBe('down');
  });

  it('rejects unknown dependency states', () => {
    expect(
      readinessResponseSchema.safeParse({
        status: 'ready',
        checks: { mysql: { status: 'maybe', latencyMs: 1 } },
      }).success,
    ).toBe(false);
  });
});

describe('apiErrorSchema', () => {
  it('accepts the error envelope with validation details', () => {
    const parsed = apiErrorSchema.parse({
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Invalid request',
        requestId: 'abc',
        details: [{ path: 'body.email', message: 'Invalid email' }],
      },
    });
    expect(parsed.error.details).toHaveLength(1);
  });

  it('rejects unknown error codes', () => {
    expect(apiErrorSchema.safeParse({ error: { code: 'OOPS', message: 'x' } }).success).toBe(false);
  });
});
