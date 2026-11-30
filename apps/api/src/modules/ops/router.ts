import { createHash, timingSafeEqual } from 'node:crypto';
import { CONTRACTS, type MailPause } from '@resolve/shared';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Bind } from '../../http/contract-route.js';
import { AppError } from '../../http/errors.js';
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
 * Gate for /api/v1/ops/* (Phase 6 review L2): runs BEFORE validation and every limiter, so a
 * request without a valid operator token always gets the same 404 (no field list, no 429). Each
 * operator has a named token (`OPERATOR_TOKENS=label:sha256,...`); the label lands in
 * `res.locals.operator` and in the audit log.
 */
export function operatorGate(
  operators: readonly { label: string; sha256: string }[],
): RequestHandler {
  const hashes = operators.map((o) => ({ label: o.label, hash: Buffer.from(o.sha256, 'hex') }));
  return (req: Request, res: Response, next: NextFunction) => {
    const raw = req.headers[OPERATOR_TOKEN_HEADER];
    const token = typeof raw === 'string' ? raw : '';
    const given = createHash('sha256').update(token).digest();
    // Compare against every operator (constant time each) so timing does not reveal a match.
    let label: string | null = null;
    for (const o of hashes) {
      if (o.hash.length === given.length && timingSafeEqual(o.hash, given) && token.length >= 32) {
        label = o.label;
      }
    }
    if (label === null) {
      next(AppError.notFound());
      return;
    }
    res.locals['operator'] = label;
    next();
  };
}

/**
 * Operator API (Phase 3 final check FC-M1): the outbound-mail kill switch. Mount `operatorGate`
 * on the ops path first; every change is written to the audit log with the operator's label.
 */
export function registerOpsRoutes(
  bind: Bind,
  deps: { pauses: MailPauses; audit: AuditService },
): void {
  const audit = (
    action: 'mail.paused' | 'mail.resumed',
    p: MailPauseDoc,
    req: Request,
    res: Response,
  ) =>
    deps.audit.record({
      action,
      workspaceId: p.scope === 'workspace' ? p.targetId : null,
      actor: { type: 'system' },
      target: { type: 'mail_pause', id: String(p._id) },
      meta: {
        operator: String(res.locals['operator'] ?? 'unknown'),
        scope: p.scope,
        targetId: p.targetId,
        includeAccountMail: p.includeAccountMail,
        reason: p.reason,
        until: p.until?.toISOString() ?? null,
      },
      request: { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null },
    });

  bind(CONTRACTS.listMailPauses, [], async (_input, _req, res) => {
    res.set('Cache-Control', 'no-store').json({ pauses: (await deps.pauses.list()).map(toPause) });
  });

  bind(CONTRACTS.createMailPause, [], async ({ body }, req, res) => {
    const p = await deps.pauses.add({
      scope: body.scope,
      targetId: body.targetId ?? null,
      includeAccountMail: body.includeAccountMail,
      reason: body.reason,
      until: body.until ? new Date(body.until) : null,
    });
    await audit('mail.paused', p, req, res);
    res.status(201).json(toPause(p));
  });

  bind(CONTRACTS.deleteMailPause, [], async ({ params }, req, res) => {
    const p = await deps.pauses.remove(params.pauseId);
    if (!p) throw AppError.notFound();
    await audit('mail.resumed', p, req, res);
    res.status(204).end();
  });
}
