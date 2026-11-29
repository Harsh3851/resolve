import type { SseActor, SseEventData, SseEventType } from '@resolve/shared';
import type { Connection } from 'mongoose';
import type { Clock } from '../../infra/clock.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import type { ClientSession } from 'mongoose';
import { appendEventsInSession, runOutboxTransaction } from '../../infra/mongo/outbox.js';
import type { Principal } from '../context.js';

export function sseActorOf(principal: Principal): SseActor {
  return principal.kind === 'user'
    ? { type: 'user', id: principal.userId }
    : { type: 'api_key', id: principal.keyId };
}

export const SYSTEM_ACTOR: SseActor = { type: 'system', id: null };

/**
 * Publishes a standalone realtime event for changes committed in MySQL (channels, SLA
 * policies). It cannot share the MySQL transaction, so it is appended right after the commit;
 * if Mongo is down at that moment the change stands and the event is lost (logged by the
 * caller), and clients see the change on their next refetch. Mongo-side changes (tickets,
 * messages) use the transactional outbox directly instead.
 */
export class RealtimePublisher {
  constructor(
    private readonly connection: Connection,
    private readonly jobs: JobQueue,
    private readonly clock: Clock,
    private readonly ready: () => Promise<void> = () => Promise.resolve(),
  ) {}

  async publish<T extends SseEventType>(
    type: T,
    data: SseEventData<T>,
    actor: SseActor,
  ): Promise<void> {
    await this.ready();
    await runOutboxTransaction(
      this.connection,
      this.jobs,
      (tx) => {
        tx.emit(type, data, actor);
        return Promise.resolve();
      },
      { now: () => this.clock.now() },
    );
  }

  /**
   * Same, but inside the caller's own Mongo transaction when `session` is given, so the event
   * commits atomically with the caller's change (KB writes and ingestion state changes).
   */
  async publishInSession<T extends SseEventType>(
    type: T,
    data: SseEventData<T>,
    actor: SseActor,
    session?: ClientSession,
  ): Promise<void> {
    if (!session) {
      await this.publish(type, data, actor);
      return;
    }
    await this.ready();
    await appendEventsInSession(
      this.connection,
      session,
      [{ type, data, actor }],
      this.clock.now(),
    );
  }
}
