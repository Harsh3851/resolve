import { createHash, timingSafeEqual } from 'node:crypto';
import { CONTRACTS, type MailPause } from '@resolve/shared';
import type { Request } from 'express';
import type { Bind } from '../../http/contract-route.js';
import { AppError } from '../../http/errors.js';
import { createRateLimiter } from '../../http/middleware/rate-limit.js';
import type { MailPauseDoc, MailPauses } from '../../infra/mail/mail-pauses.js';
import type { AuditService } from '../audit/service.js';

export const OPERATOR_TOKEN_HEADER = 'x-resolve-operator-token';

const toPause = (p: MailPauseDoc): MailPause => ({
  id: String(p._id),
  scope: p.scope,
  targetId: p.targetId,
  includeAccountMail: p.includeAccountMail,
  reason: p.reason,
  until: p.until?.toISOString() ?? null,
  createdAt: p.createdAt.toISOString(),
});

/**
 * Operator API (Phase 3 final check FC-M1): the outbound-mail kill switch. Authenticated by a
 * platform operator token whose SHA-256 is configured (`OPERATOR_TOKEN_SHA256`); without it, or
 * with a wrong token, every route answers 404 so the API does not reveal itself. Every change is
 * written to the audit log.
 */
export function registerOpsRoutes(
  bind: Bind,
  deps: { pauses: MailPauses; audit: AuditService; tokenSha256: string | undefined },
): void {
  const expected = deps.tokenSha256 ? Buffer.from(deps.tokenSha256, 'hex') : null;
  const requireOperator = (req: Request): void => {
    const raw = req.headers[OPERATOR_TOKEN_HEADER];
    const token = typeof raw === 'string' ? raw : '';
    const given = createHash('sha256').update(token).digest();
    if (!expected || token.length < 32 || !timingSafeEqual(given, expected)) {
      throw AppError.notFound();
    }
  };
  // Brute force of the token is pointless (256 bits) but noisy: throttle per IP.
  const limiter = createRateLimiter({ name: 'ops', windowMs: 60_000, limit: 30 });
  const audit = (action: 'mail.paused' | 'mail.resumed', p: MailPauseDoc, req: Request) =>
    deps.audit.record({
      action,
      workspaceId: p.scope === 'workspace' ? p.targetId : null,
      actor: { type: 'system' },
      target: { type: 'mail_pause', id: String(p._id) },
      meta: {
        operator: true,
        scope: p.scope,
        targetId: p.targetId,
        includeAccountMail: p.includeAccountMail,
        reason: p.reason,
        until: p.until?.toISOString() ?? null,
      },
      request: { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null },
    });

  bind(CONTRACTS.listMailPauses, [limiter], async (_input, req, res) => {
    requireOperator(req);
    res.set('Cache-Control', 'no-store').json({ pauses: (await deps.pauses.list()).map(toPause) });
  });

  bind(CONTRACTS.createMailPause, [limiter], async ({ body }, req, res) => {
    requireOperator(req);
    const p = await deps.pauses.add({
      scope: body.scope,
      targetId: body.targetId ?? null,
      includeAccountMail: body.includeAccountMail,
      reason: body.reason,
      until: body.until ? new Date(body.until) : null,
    });
    await audit('mail.paused', p, req);
    res.status(201).json(toPause(p));
  });

  bind(CONTRACTS.deleteMailPause, [limiter], async ({ params }, req, res) => {
    requireOperator(req);
    const p = await deps.pauses.remove(params.pauseId);
    if (!p) throw AppError.notFound();
    await audit('mail.resumed', p, req);
    res.status(204).end();
  });
}
