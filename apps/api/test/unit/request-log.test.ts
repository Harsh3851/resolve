import { Writable } from 'node:stream';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { redactUrl, requestContext } from '../../src/http/middleware/request-context.js';
import { createLogger } from '../../src/observability/logger.js';

function capture() {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { lines, logger: createLogger('info', {}, sink) };
}

describe('access log (M7)', () => {
  it('logs only allowlisted headers and redacts sensitive query parameters', async () => {
    const { lines, logger } = capture();
    const app = express();
    app.use(requestContext(logger));
    app.get('/verify', (_req, res) => {
      res.json({ ok: true });
    });
    await request(app)
      .get('/verify?token=tok-secret-123&code=c0de&lang=en')
      .set('Authorization', 'Bearer abc.def')
      .set('Cookie', '__Secure-rs_rt=rt-1')
      .set('X-CSRF-Token', 'csrf-1')
      .set('Proxy-Authorization', 'Basic cHJveHk=')
      .set('X-Mailgun-Signature', 'mg-sig')
      .set('User-Agent', 'resolve-test')
      .expect(200);
    const out = lines.join('');
    for (const secret of [
      'tok-secret-123',
      'c0de',
      'abc.def',
      'rt-1',
      'csrf-1',
      'cHJveHk',
      'mg-sig',
    ]) {
      expect(out).not.toContain(secret);
    }
    const entry = JSON.parse(lines.find((l) => l.includes('request completed')) ?? '{}') as {
      req: { url: string; headers: Record<string, string> };
    };
    expect(entry.req.url).toBe('/verify?token=%5BREDACTED%5D&code=%5BREDACTED%5D&lang=en');
    expect(Object.keys(entry.req.headers).sort()).toEqual(['user-agent']);
  });

  it('redactUrl leaves URLs without sensitive parameters untouched', () => {
    expect(redactUrl('/a/b')).toBe('/a/b');
    expect(redactUrl('/a?page=2')).toBe('/a?page=2');
    expect(redactUrl('/a?Signature=x')).toBe('/a?Signature=%5BREDACTED%5D');
  });
});
