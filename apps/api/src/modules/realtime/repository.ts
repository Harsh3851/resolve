import type { Connection } from 'mongoose';
import { currentSequence, eventModel, type EventDoc } from '../../infra/mongo/outbox.js';
import { op } from '../../infra/mongo/trusted.js';

/** Tenant-scoped reads of the `events` outbox for SSE replay. */
export function eventsRepository(connection: Connection, workspaceId: string) {
  const model = eventModel(connection);
  return {
    /** Head of the workspace's event sequence (0 before the first event). */
    head(): Promise<number> {
      return currentSequence(connection, 'events');
    },

    /**
     * Streams events with seq > `after`, ascending, at most `limit`, fetched in small batches so a
     * replay never holds more than one batch in memory (review H3).
     */
    cursorAfter(after: number, limit: number, batchSize = 20) {
      return model
        .find({ workspaceId, seq: op({ $gt: after }) })
        .sort({ seq: 1 })
        .limit(limit)
        .batchSize(batchSize)
        .lean<EventDoc>()
        .cursor();
    },

    /** Events with seq > `after`, ascending, at most `limit`. */
    after(after: number, limit: number): Promise<EventDoc[]> {
      return model
        .find({ workspaceId, seq: op({ $gt: after }) })
        .sort({ seq: 1 })
        .limit(limit)
        .lean<EventDoc[]>()
        .exec();
    },
  };
}
