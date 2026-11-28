import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/observability/logger.js';

describe('logger redaction', () => {
  it('censors credentials in headers and secret-named fields', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const log = createLogger('info', {}, sink);
    log.info(
      {
        req: { headers: { authorization: 'Bearer abc.def', cookie: 'rt=xyz', accept: 'json' } },
        password: 'p@ss',
        user: { refreshToken: 'rt-123', name: 'Asha' },
      },
      'test',
    );
    const out = lines.join('');
    expect(out).not.toMatch(/abc\.def|rt=xyz|p@ss|rt-123/);
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('Asha');
    const parsed = JSON.parse(out) as { level: string; service: string };
    expect(parsed).toMatchObject({ level: 'info', service: 'resolve-api' });
  });
});
