import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { MailMessage } from '../../src/infra/mail/mailer.js';
import { createFatalAlerter, createOpsAlerter, RUNBOOK } from '../../src/observability/alerts.js';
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

describe('operator alerts (FC2-L2) and log redaction (Phase 6 review L1)', () => {
  it('mails each alert key at most once an hour and logs every occurrence', async () => {
    const { createOpsAlerter } = await import('../../src/observability/alerts.js');
    const sent: MailMessage[] = [];
    let t = 0;
    const alert = createOpsAlerter({
      to: 'ops@example.com',
      mailer: { send: (m) => (sent.push(m), Promise.resolve()) },
      logger: silentLogger,
      env: 'production',
      now: () => t,
    });
    alert('mail:budget', 'Outbound mail: daily send budget exhausted', { workspaceId: 'W' });
    alert('mail:budget', 'Outbound mail: daily send budget exhausted', { workspaceId: 'W' });
    alert('mail:volume:W', 'volume', { used: 120 });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((m) => m.subject)).toEqual([
      '[resolve-api] Outbound mail: daily send budget exhausted',
      '[resolve-api] volume',
    ]);
    t += 3_600_001;
    alert('mail:budget', 'Outbound mail: daily send budget exhausted', {});
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(3);
  });

  it('the mail guard raises the budget alert only when a shared pool is empty', async () => {
    const { GuardedMailer } = await import('../../src/infra/mail/guarded-mailer.js');
    const { MemoryQuotaStore } = await import('../../src/infra/quota/quota-store.js');
    const alerts: string[] = [];
    const guard = new GuardedMailer(
      { send: () => Promise.resolve() },
      new MemoryQuotaStore(),
      {
        perRecipientHour: 100,
        perRecipientDay: 100,
        dailyBudget: 3,
        priorityReserve: 1,
        replyReserve: 0,
      },
      silentLogger,
      undefined,
      (key) => alerts.push(key),
    );
    const invite = (i: number) =>
      guard
        .send({ to: `i${String(i)}@x.example`, subject: 's', text: 't', html: 'h', tag: 'invite' })
        .catch(() => undefined);
    await invite(1);
    await invite(2);
    expect(alerts).toEqual([]);
    await invite(3); // the notice/burst pool (2) is empty
    expect(alerts).toEqual(['mail:budget']);
  });

  it('redacts CSAT tokens in logged paths', async () => {
    const { redactUrl } = await import('../../src/http/middleware/request-context.js');
    expect(redactUrl('/api/v1/csat/v1.abc.def')).toBe('/api/v1/csat/[REDACTED]');
    expect(redactUrl('/api/v1/csat/v1.abc.def?x=1')).toBe('/api/v1/csat/[REDACTED]?x=1');
    expect(redactUrl('/api/v1/tickets/abc')).toBe('/api/v1/tickets/abc');
  });
});

describe('alert runbook link (functional audit C)', () => {
  it('points every alert mail at a DEPLOY.md section that exists', async () => {
    const deploy = readFileSync(
      fileURLToPath(new URL('../../../../docs/DEPLOY.md', import.meta.url)),
      'utf8',
    );
    expect(RUNBOOK).toBe('docs/DEPLOY.md section 8, "Incidents and alerts"');
    expect(deploy).toMatch(/^## 8\. Operations$/m);
    expect(deploy).toMatch(/^### Incidents and alerts$/m);
    // Every alert subject the code can send is explained there.
    for (const subject of [
      'startupFailed',
      'uncaughtException',
      'unhandledRejection',
      'http server error',
      'Outbound mail: daily send budget exhausted',
      'Outbound mail: one workspace is using more than half of the reply budget',
      'Platform storage admission control',
      'Platform storage READ-ONLY',
      'Pages Functions quota',
    ]) {
      expect(deploy, subject).toContain(subject);
    }
    const sent: MailMessage[] = [];
    const fatal = createFatalAlerter({
      to: 'ops@example.com',
      mailer: { send: (m) => (sent.push(m), Promise.resolve()) },
      logger: silentLogger,
      meta: { env: 'production', version: '1' },
    });
    await fatal.notify('startupFailed', new Error('x'));
    createOpsAlerter({
      to: 'ops@example.com',
      mailer: { send: (m) => (sent.push(m), Promise.resolve()) },
      logger: silentLogger,
      env: 'production',
    })('k', 'subject', {});
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(2);
    for (const m of sent) expect(m.text).toContain(RUNBOOK);
  });
});
