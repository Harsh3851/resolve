import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Bind } from '../../http/contract-route.js';
import type { Clock } from '../../infra/clock.js';
import { PermanentJobError, type JobQueue, type JobSpec } from '../../infra/jobs/queue.js';
import type { JobRunner } from '../../infra/jobs/runner.js';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { notificationModel } from '../../infra/mongo/models/notifications.js';
import { registerOutboxJobHook, type EventDoc } from '../../infra/mongo/outbox.js';
import type { SystemEvent, SystemEventBus } from '../../infra/mongo/system-events.js';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import type { WorkspacesService } from '../workspaces/service.js';
import {
  DEFAULT_NOTIFICATION_LIMITS,
  registerNotificationRoutes,
  type NotificationLimits,
} from './router.js';
import { NOTIFICATION_FANOUT_JOB, NotificationsService } from './service.js';
import { notificationsSystemRepository } from './system-repository.js';

export interface NotificationsModule {
  service: NotificationsService;
  register(bind: Bind): void;
  /** Creates the collection and its indexes (TTL and the idempotency index included). */
  ready(): Promise<void>;
  /** Account deletion: the account's feeds in every workspace. */
  forgetUser(userId: string): Promise<void>;
}

/**
 * The outbox hook, guarded: it runs inside every ticket write's transaction, so a fault in the
 * notification code is logged and costs only the notification, never the ticket write.
 */
export function notificationsHook(
  logger: Logger,
): (workspaceId: string, events: readonly EventDoc[]) => JobSpec[] {
  return (workspaceId, events) => {
    try {
      return NotificationsService.jobsFor(workspaceId, events);
    } catch (err) {
      logger.error({ err, workspaceId }, 'notification hook failed; the ticket write is kept');
      return [];
    }
  };
}

/** Notification centre (ADR-0024) on the shared job queue, runner and outbox. */
export function composeNotifications(deps: {
  mongo: Connection;
  logger: Logger;
  queue: JobQueue;
  runner: JobRunner;
  clock: Clock;
  workspaces: WorkspacesService;
  /** Read receipts reach the member's open streams on every instance (off the event log). */
  systemEvents?: SystemEventBus;
  limits?: Partial<NotificationLimits>;
}): NotificationsModule {
  const logger = deps.logger.child({ module: 'notifications' });
  const bus = deps.systemEvents;
  const service = new NotificationsService({
    connection: deps.mongo,
    queue: deps.queue,
    clock: deps.clock,
    logger,
    members: (ws) => deps.workspaces.recipients(ws),
    ...(bus ? { publish: (e: SystemEvent) => bus.publish(e) } : {}),
  });

  deps.runner.register(NOTIFICATION_FANOUT_JOB, async (job) => {
    if (!job.workspaceId) throw new PermanentJobError('job without a workspace');
    await service.fanout(job.workspaceId, job.payload);
  });
  // Committed ticket events queue their fan-out in the same transaction (no request-path work).
  registerOutboxJobHook('notifications', notificationsHook(logger));

  deps.workspaces.onMemberRemoved(async (workspaceId, userId) => {
    try {
      await runInTenant({ workspaceId: toWorkspaceId(workspaceId) }, () =>
        service.forgetMember(workspaceId, userId),
      );
    } catch (err) {
      // The feed then ages out with the TTL; the former member can no longer read it anyway.
      logger.warn({ err, workspaceId }, 'notifications of a removed member not deleted');
    }
  });

  return {
    service,
    register: (bind) => {
      registerNotificationRoutes(bind, service, { ...DEFAULT_NOTIFICATION_LIMITS, ...deps.limits });
    },
    ready: () => ensureIndexes(deps.mongo, [notificationModel(deps.mongo)] as unknown as never[]),
    forgetUser: async (userId) => {
      await notificationsSystemRepository.deleteForUser(deps.mongo, userId);
    },
  };
}
