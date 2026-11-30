import type { Connection } from 'mongoose';
import { eventModel } from '../../infra/mongo/outbox.js';
import { op } from '../../infra/mongo/trusted.js';
import { runAsSystem } from '../../infra/tenancy/context.js';

/**
 * The one cross-tenant read of the analytics scheduler: which workspaces committed events since
 * `since` (served by the events TTL index on createdAt). Only ids come back; each workspace is
 * then rolled up by a job in its own tenant scope.
 */
export const analyticsSystemRepository = {
  activeWorkspaces(connection: Connection, since: Date): Promise<string[]> {
    return runAsSystem(
      'analytics scheduler: workspaces with recent activity',
      async () => {
        const ids: unknown[] = await eventModel(connection)
          .distinct('workspaceId', { createdAt: op({ $gte: since }) })
          .exec();
        return ids.filter((v): v is string => typeof v === 'string').slice(0, 10_000);
      },
      { routine: true },
    );
  },
};
