import { describe, expect, it } from 'vitest';
import type { MailMessage } from '../../src/infra/mail/mailer.js';
import { createFatalAlerter } from '../../src/observability/alerts.js';
import { REDACT_PATHS } from '../../src/observability/logger.js';
import { silentLogger } from '../helpers/test-app.js';

/** Phase 9 alerting: one email per fatal event window, bounded, never throwing. */
describe('fatal alerts', () => {
  it('emails the error once per window and nothing when no recipient is configured', async () => {
    const sent: MailMessage[] = [];
    let t = 1_000_000;
    const alerter = createFatalAlerter({
      to: 'ops@example.com',
      mailer: { send: (m) => (sent.push(m), Promise.resolve()) },
      logger: silentLogger,
      meta: { env: 'production', version: '1.2.3' },
      now: () => t,
    });
    await alerter.notify('startupFailed', new Error('mongo unreachable <b>'));
    await alerter.notify('uncaughtException', new Error('again'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: 'ops@example.com',
      subject: '[resolve-api] startupFailed',
    });
    expect(sent[0]?.text).toContain('Error: mongo unreachable <b>');
    expect(sent[0]?.html).not.toContain('<b>');
    t += 11 * 60_000;
    await alerter.notify('uncaughtException', 'string reason');
    expect(sent).toHaveLength(2);
    const off = createFatalAlerter({
      to: undefined,
      mailer: { send: () => Promise.reject(new Error('must not send')) },
      logger: silentLogger,
      meta: { env: 'production', version: '1' },
    });
    await expect(off.notify('x', new Error('y'))).resolves.toBeUndefined();
  });

  it('does not hang or throw when the mail transport fails or stalls', async () => {
    const failing = createFatalAlerter({
      to: 'ops@example.com',
      mailer: { send: () => Promise.reject(new Error('smtp down')) },
      logger: silentLogger,
      meta: { env: 'production', version: '1' },
    });
    await expect(failing.notify('x', new Error('y'))).resolves.toBeUndefined();
    const stalled = createFatalAlerter({
      to: 'ops@example.com',
      mailer: { send: () => new Promise(() => undefined) },
      logger: silentLogger,
      meta: { env: 'production', version: '1' },
      timeoutMs: 50,
    });
    const started = Date.now();
    await stalled.notify('x', new Error('y'));
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('redacts the proxy secret and the operator token from request logs', () => {
    expect(REDACT_PATHS).toEqual(
      expect.arrayContaining([
        'req.headers["x-resolve-proxy-secret"]',
        'req.headers["x-resolve-operator-token"]',
      ]),
    );
  });
});
