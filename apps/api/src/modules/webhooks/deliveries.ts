import mongoose, { type Connection } from 'mongoose';
import {
  integrationsModels,
  type WebhookAttemptDoc,
  type WebhookDeliveryDoc,
} from '../../infra/mongo/models/integrations.js';
import { op } from '../../infra/mongo/trusted.js';

/** Deliveries (and their log) are kept this long. */
export const DELIVERY_RETENTION_MS = 30 * 86_400_000;
/** Attempts kept in a delivery's log. */
const LOG_LIMIT = 30;

/** Tenant-scoped delivery access (Mongo tenancy plugin). */
export function deliveriesRepository(connection: Connection, workspaceId: string) {
  const m = integrationsModels(connection).deliveries;
  const ws = { workspaceId };
  const oid = (id: string) => new mongoose.Types.ObjectId(id);

  return {
    /** Creates the delivery of an event to an endpoint once (idempotent fan-out). */
    async upsert(doc: {
      endpointId: string;
      eventId: string;
      eventType: string;
      body: string;
      now: Date;
    }): Promise<{ delivery: WebhookDeliveryDoc; created: boolean }> {
      try {
        const [created] = await m.create([
          {
            ...ws,
            endpointId: doc.endpointId,
            eventId: doc.eventId,
            eventType: doc.eventType,
            body: doc.body,
            status: 'pending',
            attempts: 0,
            totalAttempts: 0,
            series: 1,
            nextAttemptAt: doc.now,
            sendingUntil: null,
            lastStatusCode: null,
            lastError: null,
            log: [],
            createdAt: doc.now,
            updatedAt: doc.now,
            expiresAt: new Date(doc.now.getTime() + DELIVERY_RETENTION_MS),
          },
        ]);
        if (!created) throw new Error('delivery insert returned nothing');
        return { delivery: created.toObject(), created: true };
      } catch (err) {
        if ((err as { code?: unknown }).code !== 11000) throw err;
        const existing = await m
          .findOne({ ...ws, eventId: doc.eventId, endpointId: doc.endpointId })
          .lean<WebhookDeliveryDoc>()
          .exec();
        if (!existing) throw err;
        return { delivery: existing, created: false };
      }
    },

    find(id: string): Promise<WebhookDeliveryDoc | null> {
      return m
        .findOne({ ...ws, _id: op({ $eq: oid(id) }) })
        .lean<WebhookDeliveryDoc>()
        .exec();
    },

    findForEndpoint(endpointId: string, id: string): Promise<WebhookDeliveryDoc | null> {
      return m
        .findOne({ ...ws, endpointId, _id: op({ $eq: oid(id) }) })
        .lean<WebhookDeliveryDoc>()
        .exec();
    },

    list(
      endpointId: string,
      q: { status?: WebhookDeliveryDoc['status']; before?: string; limit: number },
    ): Promise<WebhookDeliveryDoc[]> {
      return m
        .find({
          ...ws,
          endpointId,
          ...(q.status ? { status: q.status } : {}),
          ...(q.before ? { _id: op({ $lt: oid(q.before) }) } : {}),
        })
        .select({ body: 0, log: 0 })
        .sort({ _id: -1 })
        .limit(q.limit)
        .lean<WebhookDeliveryDoc[]>()
        .exec();
    },

    /** Pending deliveries of an endpoint (backlog cap, Phase 6 review H1). */
    countPending(endpointId: string): Promise<number> {
      return m.countDocuments({ ...ws, endpointId, status: 'pending' }).exec();
    },

    /** Dead-letters a fresh delivery without an attempt (backlog full). */
    async deadLetter(id: string, reason: string, now: Date): Promise<void> {
      await m
        .updateOne(
          { ...ws, _id: op({ $eq: oid(id) }), status: 'pending' },
          { $set: { status: 'dead', lastError: reason, nextAttemptAt: null, updatedAt: now } },
        )
        .exec();
    },

    /** Deliveries of the endpoint currently being sent (per-endpoint concurrency cap). */
    countSending(endpointId: string, now: Date): Promise<number> {
      return m.countDocuments({ ...ws, endpointId, sendingUntil: op({ $gt: now }) }).exec();
    },

    /** Claims a pending delivery of `series` for sending; null when no longer due. */
    claim(
      id: string,
      series: number,
      now: Date,
      leaseMs: number,
    ): Promise<WebhookDeliveryDoc | null> {
      return m
        .findOneAndUpdate(
          {
            ...ws,
            _id: op({ $eq: oid(id) }),
            series,
            status: 'pending',
            $or: [{ sendingUntil: null }, { sendingUntil: op({ $lte: now }) }],
          },
          { $set: { sendingUntil: new Date(now.getTime() + leaseMs), updatedAt: now } },
          { new: true },
        )
        .lean<WebhookDeliveryDoc>()
        .exec();
    },

    /** Records an attempt and the delivery's new state (only for the series that sent it). */
    async recordAttempt(
      id: string,
      series: number,
      attempt: WebhookAttemptDoc,
      next: {
        status: WebhookDeliveryDoc['status'];
        nextAttemptAt: Date | null;
      },
      now: Date,
    ): Promise<WebhookDeliveryDoc | null> {
      return m
        .findOneAndUpdate(
          { ...ws, _id: op({ $eq: oid(id) }), series },
          {
            $set: {
              status: next.status,
              nextAttemptAt: next.nextAttemptAt,
              sendingUntil: null,
              lastStatusCode: attempt.statusCode,
              lastError: attempt.error,
              updatedAt: now,
            },
            $inc: { attempts: 1, totalAttempts: 1 },
            $push: { log: { $each: [attempt], $slice: -LOG_LIMIT } },
          },
          { new: true },
        )
        .lean<WebhookDeliveryDoc>()
        .exec();
    },

    /** Ends a pending delivery without an attempt (endpoint deleted or disabled). */
    async abandon(id: string, series: number, reason: string, now: Date): Promise<void> {
      await m
        .updateOne(
          { ...ws, _id: op({ $eq: oid(id) }), series, status: 'pending' },
          {
            $set: {
              status: 'failed',
              lastError: reason,
              nextAttemptAt: null,
              sendingUntil: null,
              updatedAt: now,
            },
          },
        )
        .exec();
    },

    /** Releases the send lease (a deferred attempt) without recording anything. */
    async release(id: string, series: number, now: Date): Promise<void> {
      await m
        .updateOne(
          { ...ws, _id: op({ $eq: oid(id) }), series },
          { $set: { sendingUntil: null, updatedAt: now } },
        )
        .exec();
    },

    /** Starts a new series for a finished delivery (manual redeliver). */
    restart(id: string, endpointId: string, now: Date): Promise<WebhookDeliveryDoc | null> {
      return m
        .findOneAndUpdate(
          {
            ...ws,
            endpointId,
            _id: op({ $eq: oid(id) }),
            status: op({ $in: ['succeeded', 'failed', 'dead'] }),
          },
          {
            $set: {
              status: 'pending',
              attempts: 0,
              nextAttemptAt: now,
              sendingUntil: null,
              updatedAt: now,
              expiresAt: new Date(now.getTime() + DELIVERY_RETENTION_MS),
            },
            $inc: { series: 1 },
          },
          { new: true },
        )
        .lean<WebhookDeliveryDoc>()
        .exec();
    },

    /** Inserts a finished test delivery (ping). */
    async insertPing(doc: Omit<WebhookDeliveryDoc, 'workspaceId'>): Promise<WebhookDeliveryDoc> {
      const [created] = await m.create([{ ...doc, ...ws }]);
      if (!created) throw new Error('delivery insert returned nothing');
      return created.toObject();
    },

    async deleteForEndpoint(endpointId: string): Promise<void> {
      await m.deleteMany({ ...ws, endpointId, status: 'pending' }).exec();
    },
  };
}

export type DeliveriesRepository = ReturnType<typeof deliveriesRepository>;
