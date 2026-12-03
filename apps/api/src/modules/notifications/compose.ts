import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Bind } from '../../http/contract-route.js';
import type { Clock } from '../../infra/clock.js';
import { PermanentJobError, type JobQueue } from '../../infra/jobs/queue.js';
import type { JobRunner } from '../../infra/jobs/runner.js';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { notificationModel } from '../../infra/mongo/models/notifications.js';
import { registerOutboxJobHook } from '../../infra/mongo/outbox.js';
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

/** Notification centre (ADR-0024) on the shared job queue, runner and outbox. */
export function composeNotifications(deps: {
  mongo: Connection;
  logger: Logger;
  queue: JobQueue;
  runner: JobRunner;
  clock: Clock;
  workspaces: WorkspacesService;
  limits?: Partial<NotificationLimits>;
}): NotificationsModule {
  const logger = deps.logger.child({ module: 'notifications' });
  const service = new NotificationsService({
    connection: deps.mongo,
    queue: deps.queue,
    clock: deps.clock,
    logger,
    members: (ws) => deps.workspaces.recipients(ws),
  });

  deps.runner.register(NOTIFICATION_FANOUT_JOB, async (job) => {
    if (!job.workspaceId) throw new PermanentJobError('job without a workspace');
    await service.fanout(job.workspaceId, job.payload);
  });
  // Committed ticket events queue their fan-out in the same transaction (no request-path work).
  registerOutboxJobHook('notifications', (ws, events) => NotificationsService.jobsFor(ws, events));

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
