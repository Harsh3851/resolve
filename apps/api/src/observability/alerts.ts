import type { Logger } from 'pino';
import type { Mailer } from '../infra/mail/mailer.js';

/*
 * Fatal-error alerting for the free tier (Phase 9): one email to ALERT_EMAIL when the process
 * fails to start or crashes, at most one per `minIntervalMs` per process (a crash loop does not
 * flood the inbox or the Gmail quota). Render's own deploy-failure and health-check
 * notifications cover the cases where the process cannot even send mail. Only the error's name,
 * message and stack are sent: never request data, headers or configuration.
 */

export interface FatalAlerter {
  /** Sends the alert (bounded by `timeoutMs`); never throws. */
  notify(event: string, err: unknown): Promise<void>;
}

const MAX_TEXT = 4_000;
/** Where every alert mail points; the heading exists in docs/DEPLOY.md (unit-tested). */
export const RUNBOOK = 'docs/DEPLOY.md section 8, "Incidents and alerts"';

function describe(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}\n\n${err.stack ?? ''}`;
  return String(err);
}

export function createFatalAlerter(opts: {
  to: string | undefined;
  mailer: Mailer;
  logger: Logger;
  meta: { env: string; version: string };
  minIntervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
}): FatalAlerter {
  const minInterval = opts.minIntervalMs ?? 10 * 60_000;
  const timeout = opts.timeoutMs ?? 5_000;
  const now = opts.now ?? Date.now;
  let last = Number.NEGATIVE_INFINITY;
  return {
    async notify(event, err) {
      if (!opts.to) return;
      const at = now();
      if (at - last < minInterval) return;
      last = at;
      const text = [
        `resolve-api ${opts.meta.env} ${opts.meta.version}: ${event} at ${new Date(at).toISOString()}`,
        '',
        describe(err).slice(0, MAX_TEXT),
        '',
        `Logs: Render dashboard > resolve-api > Logs. Runbook: ${RUNBOOK}.`,
      ].join('\n');
      const send = opts.mailer.send({
        to: opts.to,
        subject: `[resolve-api] ${event}`,
        text,
        html: `<pre>${text.replace(/[&<>]/g, (c) => `&#${String(c.charCodeAt(0))};`)}</pre>`,
        tag: 'security_notice',
      });
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeout);
        timer.unref();
      });
      try {
        await Promise.race([send, limit]);
      } catch (e) {
        opts.logger.warn({ err: e }, 'fatal alert email not sent');
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

/**
 * Operator alerts for abuse and budget signals (Phase 3 final check FC2-L2): mailed to
 * ALERT_EMAIL through the raw transport (not the guarded mailer, so an exhausted budget can still
 * be reported), at most one mail per key per `minIntervalMs`. Runbook: docs/DEPLOY.md section 8,
 * "Incidents and alerts". Never throws, never blocks the caller.
 */
export function createOpsAlerter(opts: {
  to: string | undefined;
  mailer: Mailer;
  logger: Logger;
  env: string;
  minIntervalMs?: number;
  now?: () => number;
}): (key: string, subject: string, details: Record<string, unknown>) => void {
  const minInterval = opts.minIntervalMs ?? 3_600_000;
  const now = opts.now ?? Date.now;
  const last = new Map<string, number>();
  return (key, subject, details) => {
    opts.logger.warn({ alert: key, ...details }, subject);
    if (!opts.to) return;
    const at = now();
    if (at - (last.get(key) ?? Number.NEGATIVE_INFINITY) < minInterval) return;
    if (last.size > 1_000) last.clear();
    last.set(key, at);
    const text = [
      `resolve-api ${opts.env}: ${subject} (${new Date(at).toISOString()})`,
      '',
      ...Object.entries(details).map(([k, v]) => `${k}: ${String(v)}`),
      '',
      `Runbook: ${RUNBOOK} (pause mail with /api/v1/ops/mail-pauses).`,
    ].join('\n');
    opts.mailer
      .send({
        to: opts.to,
        subject: `[resolve-api] ${subject}`,
        text,
        html: `<pre>${text.replace(/[&<>]/g, (c) => `&#${String(c.charCodeAt(0))};`)}</pre>`,
        tag: 'security_notice',
      })
      .catch((err: unknown) => {
        opts.logger.warn({ err, alert: key }, 'operator alert email not sent');
      });
  };
}
