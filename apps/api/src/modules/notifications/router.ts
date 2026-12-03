import { CONTRACTS } from '@resolve/shared';
import type { Request } from 'express';
import type { Bind } from '../../http/contract-route.js';
import { principalOf, tenantContext } from '../../http/middleware/auth.js';
import { createRateLimiter } from '../../http/middleware/rate-limit.js';
import type { NotificationsService } from './service.js';

export interface NotificationLimits {
  /** Feed reads per member per minute (the bell polls only as a fallback to the stream). */
  listsPerMinute: number;
  /** Mark-read calls per member per minute (opening tickets, clicking items). */
  marksPerMinute: number;
}

export const DEFAULT_NOTIFICATION_LIMITS: NotificationLimits = {
  listsPerMinute: 60,
  marksPerMinute: 120,
};

const memberKey = (req: Request): string => {
  const p = req.res ? principalOf(req.res) : null;
  return p?.kind === 'user' ? p.userId : 'unknown';
};

export function registerNotificationRoutes(
  bind: Bind,
  notifications: NotificationsService,
  limits: NotificationLimits = DEFAULT_NOTIFICATION_LIMITS,
): void {
  // Per member, on top of the per-principal and per-workspace limits (in-process, ADR-0012).
  const lists = createRateLimiter({
    name: 'notifications-list',
    windowMs: 60_000,
    limit: limits.listsPerMinute,
    key: memberKey,
  });
  const marks = createRateLimiter({
    name: 'notifications-mark',
    windowMs: 60_000,
    limit: limits.marksPerMinute,
    key: memberKey,
  });

  bind(CONTRACTS.listNotifications, [lists], async ({ query }, _req, res) => {
    res.set('Cache-Control', 'no-store').json(await notifications.list(tenantContext(res), query));
  });

  bind(CONTRACTS.markNotificationRead, [marks], async ({ params }, _req, res) => {
    res.json(await notifications.markRead(tenantContext(res), params.notificationId));
  });

  bind(CONTRACTS.markAllNotificationsRead, [marks], async (_input, _req, res) => {
    res.json(await notifications.markAllRead(tenantContext(res)));
  });

  bind(CONTRACTS.markTicketNotificationsRead, [marks], async ({ params }, _req, res) => {
    res.json(await notifications.markTicketRead(tenantContext(res), params.ticketId));
  });
}
