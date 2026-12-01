import type { Logger } from 'pino';
import { Types, type Connection } from 'mongoose';
import {
  QUARANTINE_PAYLOAD_BYTES,
  QUARANTINE_RETENTION_DAYS,
  ticketingModels,
  type InboundQuarantineDoc,
} from '../mongo/models/ticketing.js';
import { op } from '../mongo/trusted.js';
import { storageQuotaFor } from '../storage/storage-quota.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

export interface QuarantineRecord {
  source: 'imap' | 'webhook';
  reason: 'poison' | 'transient_exhausted' | 'throttled';
  mailbox?: string;
  uid?: number;
  routedWorkspaceId?: string;
  channelId?: string;
  senderVerified?: boolean;
  messageId?: string | null;
  from?: string | null;
  subject?: string | null;
  error?: string;
  /** Raw MIME (poison mail: it could not be parsed, so this is all there is). */
  raw?: Buffer | null;
  /** Normalised mail as JSON (throttled mail, for an admin release). */
  email?: string | null;
  /** Original size in bytes, when neither payload is given. */
  size?: number;
  now: Date;
}

/**
 * Storage budget of the quarantine (re-review RH3). An anonymous flood to one public address must
 * not fill the database (Atlas M0 is 512 MB): payloads are kept only for the first messages, the
 * rest is metadata, and beyond a record cap messages are only counted in hourly summaries.
 */
export interface QuarantineLimits {
  /** Throttled messages per workspace per day that keep their payload (releasable). */
  payloadPerWorkspaceDay: number;
  /** Messages platform-wide per hour that keep a payload. */
  payloadPerHour: number;
  /** Payload bytes platform-wide per day. */
  payloadBytesPerDay: number;
  /** Metadata records per workspace per day; beyond it messages are summarised. */
  recordsPerWorkspaceDay: number;
  /** Metadata records platform-wide per hour; beyond it messages are summarised. */
  recordsPerHour: number;
}

export const DEFAULT_QUARANTINE_LIMITS: QuarantineLimits = {
  payloadPerWorkspaceDay: 20,
  payloadPerHour: 30,
  payloadBytesPerDay: 8 * 1024 * 1024,
  recordsPerWorkspaceDay: 200,
  recordsPerHour: 200,
};

/** A quarantined message as an admin sees it (no payload). */
export interface QuarantineEntry {
  id: string;
  reason: InboundQuarantineDoc['reason'];
  messageId: string | null;
  from: string | null;
  subject: string | null;
  senderVerified: boolean;
  size: number;
  payload: InboundQuarantineDoc['payload'];
  /** An admin can release it into the inbox (payload kept, not released yet). */
  releasable: boolean;
  releasedAt: Date | null;
  releasedTicketId: string | null;
  createdAt: Date;
}

export interface QuarantineSummary {
  /** Messages only counted (over the record cap) in the listed period. */
  summarised: number;
}

const toEntry = (d: InboundQuarantineDoc): QuarantineEntry => ({
  id: String(d._id),
  reason: d.reason,
  messageId: d.messageId,
  from: d.from,
  subject: d.subject,
  senderVerified: d.senderVerified,
  size: d.size,
  payload: d.payload,
  releasable: d.reason === 'throttled' && d.payload === 'full' && d.releasedAt === null,
  releasedAt: d.releasedAt,
  releasedTicketId: d.releasedTicketId,
  createdAt: d.createdAt,
});

/** Stores quarantined inbound mail within the storage budget (system collection). */
export function inboundQuarantine(
  connection: Connection,
  opts: { limits?: Partial<QuarantineLimits>; logger?: Logger } = {},
) {
  const model = ticketingModels(connection).quarantine;
  const limits = { ...DEFAULT_QUARANTINE_LIMITS, ...opts.limits };
  const expiry = (now: Date) => new Date(now.getTime() + QUARANTINE_RETENTION_DAYS * DAY);
  const records = (filter: object) => model.countDocuments({ summaryKey: null, ...filter }).exec();

  async function summarise(r: QuarantineRecord, why: string): Promise<void> {
    const hour = r.now.toISOString().slice(0, 13);
    const key = `${r.routedWorkspaceId ?? '-'}:${r.reason}:${hour}`;
    const res = await model
      .updateOne(
        { summaryKey: key },
        {
          $inc: { count: 1 },
          $setOnInsert: {
            source: r.source,
            reason: r.reason,
            routedWorkspaceId: r.routedWorkspaceId ?? null,
            error: `summarised: ${why}`,
            createdAt: r.now,
            expiresAt: expiry(r.now),
          },
        },
        { upsert: true },
      )
      .exec();
    if (res.upsertedCount > 0) {
      // Alertable, once per workspace/reason/hour: mail is now only being counted.
      opts.logger?.error(
        { workspaceId: r.routedWorkspaceId, reason: r.reason, cap: why },
        'inbound quarantine over its record cap; summarising',
      );
    }
  }

  /** Payload bytes stored platform-wide in the last day (bounded by payloadPerHour * 24 docs). */
  async function payloadBytesToday(since: Date): Promise<number> {
    const [row] = await model.aggregate<{ bytes: number }>([
      { $match: { createdAt: { $gte: since }, storedBytes: { $gt: 0 } } },
      { $group: { _id: null, bytes: { $sum: '$storedBytes' } } },
    ]);
    return row?.bytes ?? 0;
  }

  return {
    async add(r: QuarantineRecord): Promise<void> {
      const now = r.now.getTime();
      const dayAgo = new Date(now - DAY);
      const hourAgo = new Date(now - HOUR);
      const ws = r.routedWorkspaceId ?? null;

      if (
        ws &&
        (await records({ routedWorkspaceId: ws, createdAt: op({ $gte: dayAgo }) })) >=
          limits.recordsPerWorkspaceDay
      ) {
        return summarise(r, 'workspace_records');
      }
      if ((await records({ createdAt: op({ $gte: hourAgo }) })) >= limits.recordsPerHour) {
        return summarise(r, 'global_records');
      }

      // Candidate payload: raw MIME is cut at the cap; normalised mail is kept whole or not at all
      // (a cut JSON could not be released).
      let raw: Buffer | null = null;
      let email: string | null = null;
      let payload: InboundQuarantineDoc['payload'] = 'none';
      if (r.raw && r.raw.length > 0) {
        raw = r.raw.subarray(0, QUARANTINE_PAYLOAD_BYTES);
        payload = raw.length < r.raw.length ? 'truncated' : 'full';
      } else if (r.email && Buffer.byteLength(r.email) <= QUARANTINE_PAYLOAD_BYTES) {
        email = r.email;
        payload = 'full';
      }
      let bytes = (raw?.length ?? 0) + (email ? Buffer.byteLength(email) : 0);
      if (bytes > 0) {
        const withPayload = { storedBytes: op({ $gt: 0 }) };
        const keep =
          (r.reason !== 'throttled' ||
            !ws ||
            (await records({
              ...withPayload,
              routedWorkspaceId: ws,
              createdAt: op({ $gte: dayAgo }),
            })) < limits.payloadPerWorkspaceDay) &&
          (await records({ ...withPayload, createdAt: op({ $gte: hourAgo }) })) <
            limits.payloadPerHour &&
          (await payloadBytesToday(dayAgo)) + bytes <= limits.payloadBytesPerDay;
        // The payload also counts against the routed workspace's storage quota (RS-H2); over it,
        // only the metadata is kept (the message can still be inspected, not released).
        const quota = storageQuotaFor(connection);
        const charged =
          !keep || !ws || !quota ? true : await quota.tryReserve(ws, bytes, 'quarantine');
        if (!keep || !charged) {
          raw = null;
          email = null;
          payload = 'none';
          bytes = 0;
          opts.logger?.warn(
            { workspaceId: ws, reason: r.reason },
            keep
              ? 'workspace storage quota reached; keeping quarantine metadata only'
              : 'inbound quarantine payload budget reached; keeping metadata only',
          );
        }
      }
      await model.create({
        source: r.source,
        reason: r.reason,
        mailbox: r.mailbox ?? null,
        uid: r.uid ?? null,
        routedWorkspaceId: ws,
        channelId: r.channelId ?? null,
        senderVerified: r.senderVerified === true,
        messageId: r.messageId?.slice(0, 500) ?? null,
        from: r.from?.slice(0, 254) ?? null,
        subject: r.subject?.slice(0, 250) ?? null,
        error: r.error?.slice(0, 300) ?? null,
        size: r.raw?.length ?? (r.email ? Buffer.byteLength(r.email) : (r.size ?? 0)),
        raw,
        email,
        storedBytes: bytes,
        payload,
        summaryKey: null,
        count: 1,
        releasedAt: null,
        releasedTicketId: null,
        createdAt: r.now,
        expiresAt: expiry(r.now),
      });
    },

    /** Throttled mail of one workspace, newest first, plus how many were only summarised. */
    async list(
      workspaceId: string,
      query: { limit: number; before?: Date },
    ): Promise<{ entries: QuarantineEntry[]; summary: QuarantineSummary }> {
      const docs = await model
        .find({
          routedWorkspaceId: workspaceId,
          reason: 'throttled',
          summaryKey: null,
          ...(query.before ? { createdAt: op({ $lt: query.before }) } : {}),
        })
        .select({ raw: 0, email: 0 })
        .sort({ createdAt: -1 })
        .limit(query.limit)
        .lean<InboundQuarantineDoc[]>()
        .exec();
      const summaries = await model
        .find({
          routedWorkspaceId: workspaceId,
          reason: 'throttled',
          summaryKey: op({ $ne: null }),
        })
        .select({ count: 1 })
        .lean<{ count: number }[]>()
        .exec();
      return {
        entries: docs.map(toEntry),
        summary: { summarised: summaries.reduce((n, s) => n + s.count, 0) },
      };
    },

    /**
     * Claims a releasable message of `workspaceId` (atomically, so two admins cannot release it
     * twice) and returns its stored mail, or null when it is not releasable.
     */
    async claimForRelease(
      workspaceId: string,
      id: string,
      now: Date,
    ): Promise<{ channelId: string | null; senderVerified: boolean; email: string } | null> {
      if (!Types.ObjectId.isValid(id)) return null;
      const doc = await model
        .findOneAndUpdate(
          {
            _id: new Types.ObjectId(id),
            routedWorkspaceId: workspaceId,
            reason: 'throttled',
            releasedAt: null,
            email: op({ $type: 'string' }),
          },
          { $set: { releasedAt: now } },
          { new: true },
        )
        .lean<InboundQuarantineDoc>()
        .exec();
      if (!doc?.email) return null;
      return { channelId: doc.channelId, senderVerified: doc.senderVerified, email: doc.email };
    },

    /**
     * Records a release (`done`, with the ticket it created, if any) or undoes the claim when the
     * release failed (`done` = null).
     */
    async finishRelease(
      workspaceId: string,
      id: string,
      done: { ticketId: string | null } | null,
    ): Promise<void> {
      await model
        .updateOne(
          { _id: new Types.ObjectId(id), routedWorkspaceId: workspaceId },
          done === null
            ? { $set: { releasedAt: null } }
            : {
                $set: {
                  releasedTicketId: done.ticketId,
                  email: null,
                  storedBytes: 0,
                  payload: 'none',
                },
              },
        )
        .exec();
    },
  };
}

export type InboundQuarantineStore = ReturnType<typeof inboundQuarantine>;
