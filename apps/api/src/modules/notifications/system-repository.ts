import type { Connection } from 'mongoose';
import { notificationModel } from '../../infra/mongo/models/notifications.js';
import { runAsSystem } from '../../infra/tenancy/context.js';

/**
 * Cross-tenant notification erasure (ADR-0024): a deleted account's feed in every workspace.
 * Rare (account deletion), so it may scan the collection; the TTL and the per-member cap keep
 * it small.
 */
export const notificationsSystemRepository = {
  async deleteForUser(connection: Connection, userId: string): Promise<number> {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(userId)) throw new Error('not an account id');
    return runAsSystem('erase a deleted account’s notifications', async () => {
      const r = await notificationModel(connection).deleteMany({ userId }).exec();
      return r.deletedCount;
    });
  },
};
