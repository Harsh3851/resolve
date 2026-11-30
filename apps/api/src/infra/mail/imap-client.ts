import { ImapFlow } from 'imapflow';
import type { Connection } from 'mongoose';
import { QUARANTINE_RAW_BYTES, ticketingModels } from '../mongo/models/ticketing.js';

/*
 * IMAP access for the shared support inbox (ADR-0016: Gmail over IMAPS with an app password).
 * The poller (modules/inbound/imap-poller.ts) only sees the small `MailboxConnector` interface,
 * so its logic is tested against a local IMAP server and the transport stays swappable.
 */

export interface ImapSettings {
  host: string;
  port: number;
  /** Implicit TLS (993). false = plain TCP, allowed outside production only (local test servers). */
  secure: boolean;
  user: string;
  /** App password. Never logged: imapflow's logger is disabled and errors are summarised. */
  password: string;
  mailbox: string;
  /** Verify the server certificate (always true in production). */
  rejectUnauthorized: boolean;
  timeoutMs?: number;
}

export interface MailboxState {
  /** UIDVALIDITY as a decimal string (it is a 32-bit unsigned value; imapflow returns a bigint). */
  uidValidity: string;
  uidNext: number;
  exists: number;
}

export interface MailboxSession {
  readonly state: MailboxState;
  /** UIDs >= `fromUid` with their RFC822 size, ascending. */
  listSince(fromUid: number): Promise<{ uid: number; size: number }[]>;
  /** Full RFC 822 source, or null when the message vanished. */
  fetchSource(uid: number): Promise<Buffer | null>;
  /** Header section only (for messages over the size cap). */
  fetchHeaders(uid: number): Promise<Buffer | null>;
  close(): Promise<void>;
}

export interface MailboxConnector {
  readonly id: string;
  open(): Promise<MailboxSession>;
}

/** Error raised by the connector with the credential-free reason only. */
export class MailboxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MailboxError';
  }
}

function describe(err: unknown, password: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Belt and braces: never let a server echo of the credential reach logs or job records.
  return raw.split(password).join('[redacted]').slice(0, 300);
}

export function imapConnector(settings: ImapSettings): MailboxConnector {
  return {
    id: `${settings.user}|${settings.mailbox}`,
    async open() {
      const timeout = settings.timeoutMs ?? 30_000;
      const client = new ImapFlow({
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        auth: { user: settings.user, pass: settings.password },
        logger: false,
        disableAutoIdle: true,
        disableCompression: true,
        connectionTimeout: timeout,
        greetingTimeout: timeout,
        socketTimeout: timeout * 2,
        tls: { rejectUnauthorized: settings.rejectUnauthorized },
      });
      // An unhandled 'error' event would crash the process; failures surface via the promises.
      client.on('error', () => undefined);
      try {
        await client.connect();
      } catch (err) {
        client.close();
        throw new MailboxError(`imap connect failed: ${describe(err, settings.password)}`);
      }
      let mb;
      try {
        mb = await client.mailboxOpen(settings.mailbox, { readOnly: true });
      } catch (err) {
        client.close();
        throw new MailboxError(`imap select failed: ${describe(err, settings.password)}`);
      }
      const wrap = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
        try {
          return await fn();
        } catch (err) {
          throw new MailboxError(`imap ${what} failed: ${describe(err, settings.password)}`);
        }
      };
      return {
        state: { uidValidity: String(mb.uidValidity), uidNext: mb.uidNext, exists: mb.exists },
        listSince: (fromUid) =>
          wrap('list', async () => {
            if (mb.exists === 0) return [];
            const rows = await client.fetchAll(
              `${String(fromUid)}:*`,
              { uid: true, size: true },
              { uid: true },
            );
            // `N:*` also matches the highest UID when N exceeds it (RFC 3501), so filter.
            return rows
              .filter((m) => m.uid >= fromUid)
              .map((m) => ({ uid: m.uid, size: m.size ?? 0 }))
              .sort((a, b) => a.uid - b.uid);
          }),
        fetchSource: (uid) =>
          wrap('fetch', async () => {
            const m = await client.fetchOne(
              String(uid),
              { uid: true, source: true },
              { uid: true },
            );
            return m && m.source ? m.source : null;
          }),
        fetchHeaders: (uid) =>
          wrap('fetch', async () => {
            const m = await client.fetchOne(
              String(uid),
              { uid: true, headers: true },
              { uid: true },
            );
            return m && m.headers ? m.headers : null;
          }),
        async close() {
          try {
            await client.logout();
          } catch {
            client.close();
          }
        },
      };
    },
  };
}

/** Checkpoint store for the poller (system collection `imap_checkpoints`). */
export function imapCheckpoints(connection: Connection) {
  const model = ticketingModels(connection).imapCheckpoints;
  return {
    async get(id: string): Promise<{
      uidValidity: string;
      lastUid: number;
      failingUid: number | null;
      failures: number;
    } | null> {
      const doc = await model.findById(id).lean();
      return doc
        ? {
            uidValidity: doc.uidValidity,
            lastUid: doc.lastUid,
            // Checkpoints written before the failure counters existed lack these fields.
            failingUid: (doc as Partial<typeof doc>).failingUid ?? null,
            failures: (doc as Partial<typeof doc>).failures ?? 0,
          }
        : null;
    },
    /** Advances the checkpoint and clears any failure streak. */
    async set(id: string, uidValidity: string, lastUid: number, now: Date): Promise<void> {
      await model.updateOne(
        { _id: id },
        { $set: { uidValidity, lastUid, failingUid: null, failures: 0, updatedAt: now } },
        { upsert: true },
      );
    },
    /** Records one more transient failure of `uid`; returns the streak length. */
    async recordFailure(id: string, uid: number, now: Date): Promise<number> {
      const current = await model.findById(id).lean();
      const previous = (current as Partial<NonNullable<typeof current>> | null)?.failures ?? 0;
      const failures = current?.failingUid === uid ? previous + 1 : 1;
      await model.updateOne(
        { _id: id },
        { $set: { failingUid: uid, failures, updatedAt: now } },
        { upsert: false },
      );
      return failures;
    },
  };
}

export interface QuarantineRecord {
  source: 'imap' | 'webhook';
  reason: 'poison' | 'transient_exhausted' | 'throttled';
  mailbox?: string;
  uid?: number;
  routedWorkspaceId?: string;
  messageId?: string | null;
  from?: string | null;
  subject?: string | null;
  error?: string;
  raw?: Buffer | null;
  now: Date;
}

/** Stores a quarantined inbound message (system collection, 30-day TTL). */
export function inboundQuarantine(connection: Connection) {
  const model = ticketingModels(connection).quarantine;
  return {
    async add(r: QuarantineRecord): Promise<void> {
      const raw = r.raw ?? null;
      await model.create({
        source: r.source,
        reason: r.reason,
        mailbox: r.mailbox ?? null,
        uid: r.uid ?? null,
        routedWorkspaceId: r.routedWorkspaceId ?? null,
        messageId: r.messageId?.slice(0, 500) ?? null,
        from: r.from?.slice(0, 254) ?? null,
        subject: r.subject?.slice(0, 250) ?? null,
        error: r.error?.slice(0, 1_000) ?? null,
        size: raw?.length ?? 0,
        raw: raw ? raw.subarray(0, QUARANTINE_RAW_BYTES) : null,
        createdAt: r.now,
      });
    },
  };
}
