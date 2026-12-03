import type { Connection } from 'mongoose';
import { AI_CHAT_SWEEP_FILTER, ticketingModels } from '../../infra/mongo/models/ticketing.js';
import { op } from '../../infra/mongo/trusted.js';
import { runAsSystem } from '../../infra/tenancy/context.js';
import {
  AI_CHAT_STALE_UNANSWERED_MS,
  AI_CHAT_SWEEP_BATCH,
  classifyStale,
  type StaleChat,
  type StaleChatRow,
} from './sweep.js';

/**
 * The sweep's one cross-tenant read: AI-active chats (not merged, not closed) quiet for at least
 * two minutes, oldest first.
 */
export function findStaleChats(connection: Connection, now: Date): Promise<StaleChat[]> {
  return runAsSystem(
    'AI chat sweep: AI-active chats with no recent activity',
    async () => {
      const rows = await ticketingModels(connection)
        .tickets.find({
          // Same expression as the partial index (merged, closed and deleted chats are never swept).
          'aiChat.state': AI_CHAT_SWEEP_FILTER['aiChat.state'],
          mergedIntoId: op({ ...AI_CHAT_SWEEP_FILTER.mergedIntoId }),
          deletedAt: AI_CHAT_SWEEP_FILTER.deletedAt,
          status: op({ $in: [...AI_CHAT_SWEEP_FILTER.status.$in] }),
          lastMessageAt: op({ $lt: new Date(now.getTime() - AI_CHAT_STALE_UNANSWERED_MS) }),
        })
        .select({ workspaceId: 1, status: 1, mergedIntoId: 1, lastMessageAt: 1, aiChat: 1 })
        .sort({ lastMessageAt: 1 })
        .limit(AI_CHAT_SWEEP_BATCH)
        .lean<StaleChatRow[]>()
        .exec();
      return rows.flatMap((r) => {
        const s = classifyStale(r, now.getTime());
        return s ? [s] : [];
      });
    },
    { routine: true },
  );
}
