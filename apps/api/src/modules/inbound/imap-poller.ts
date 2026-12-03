import type { Logger } from 'pino';
import type { Clock } from '../../infra/clock.js';
import type { MailboxConnector, QuarantineRecord } from '../../infra/mail/imap-client.js';
import { maskPaymentCards } from '../../infra/privacy/card-mask.js';
import { maskRawMessage } from '../../infra/privacy/mime-mask.js';
import { isTransientError } from '../../infra/transient.js';
import type { ChannelsService } from '../channels/service.js';
import { parseMime, type InboundEmail } from './email.js';
import { plusTagFor, splitPlusTag } from './filters.js';
import type { InboundPipeline } from './pipeline.js';

/*
 * Gmail IMAP adapter (ADR-0016, ARCHITECTURE 7.1). One shared inbox; each channel's address is
 * `inbox+<addressKey>@gmail.com` (optionally `.<replyToken>` on replies). The checkpoint is
 * UIDVALIDITY + last processed UID; a UIDVALIDITY change rescans the mailbox, and Message-ID
 * idempotency (inbound_receipts) turns the rescan into no-ops for mail already imported. The
 * checkpoint advances only after a message was handled, so a crash or a dropped connection
 * resumes at the first unprocessed message.
 */

export interface CheckpointStore {
  get(id: string): Promise<{ uidValidity: string; lastUid: number } | null>;
  set(id: string, uidValidity: string, lastUid: number, now: Date): Promise<void>;
  recordFailure(id: string, uid: number, now: Date): Promise<number>;
}

export interface QuarantineStore {
  add(record: QuarantineRecord): Promise<void>;
}

/** Transient failures of one message tolerated before it is quarantined (review C1). */
export const MAX_TRANSIENT_FAILURES = 5;

export interface PollStats {
  fetched: number;
  accepted: number;
  duplicates: number;
  ignored: number;
  unrouted: number;
  malformed: number;
  /** Messages set aside (poison or repeatedly failing) so the inbox keeps moving. */
  quarantined: number;
  resynced: boolean;
  /** More messages are waiting than one poll handles. */
  more: boolean;
}

export interface ImapPollerDeps {
  connector: MailboxConnector;
  checkpoints: CheckpointStore;
  quarantine: QuarantineStore;
  channels: ChannelsService;
  pipeline: InboundPipeline;
  /** The shared inbox address whose plus-addresses are routed. */
  inboxAddress: string;
  clock: Clock;
  logger: Logger;
  /** Larger messages are imported as headers plus a note (Gmail allows up to 25 MB). */
  maxMessageBytes?: number;
  batchSize?: number;
}

/** Why a message in the shared inbox could not be routed to a channel. */
export type UnroutedReason = 'no_plus_address' | 'unknown_address_key';

export class ImapPoller {
  private readonly log: Logger;
  private readonly maxBytes: number;
  private readonly batch: number;
  /**
   * Messages dropped since this process started, by reason (the operator's metric: Render log
   * search on `inbound mail not routed`, which carries the running totals).
   */
  readonly unroutedTotals: Record<UnroutedReason, number> = {
    no_plus_address: 0,
    unknown_address_key: 0,
  };

  constructor(private readonly deps: ImapPollerDeps) {
    this.log = deps.logger.child({ component: 'imap', mailbox: deps.connector.id.split('|')[1] });
    this.maxBytes = deps.maxMessageBytes ?? 15 * 1024 * 1024;
    this.batch = deps.batchSize ?? 200;
  }

  async pollOnce(signal?: AbortSignal): Promise<PollStats> {
    const stats: PollStats = {
      fetched: 0,
      accepted: 0,
      duplicates: 0,
      ignored: 0,
      unrouted: 0,
      malformed: 0,
      quarantined: 0,
      resynced: false,
      more: false,
    };
    const id = this.deps.connector.id;
    const session = await this.deps.connector.open();
    try {
      const { uidValidity } = session.state;
      const checkpoint = await this.deps.checkpoints.get(id);
      let from = 1;
      if (checkpoint?.uidValidity === uidValidity) {
        from = checkpoint.lastUid + 1;
      } else if (checkpoint) {
        stats.resynced = true;
        this.log.warn(
          { previous: checkpoint.uidValidity, current: uidValidity },
          'UIDVALIDITY changed; rescanning the mailbox (Message-ID dedupe prevents duplicates)',
        );
      }
      const pending = await session.listSince(from);
      stats.more = pending.length > this.batch;
      for (const { uid, size } of pending.slice(0, this.batch)) {
        if (signal?.aborted) break;
        const oversized = size > this.maxBytes;
        const raw = oversized ? await session.fetchHeaders(uid) : await session.fetchSource(uid);
        if (raw) {
          stats.fetched++;
          try {
            await this.handle(raw, oversized, size, stats);
          } catch (err) {
            // One message must never block the shared inbox for every tenant (review C1):
            // permanent failures are quarantined at once, transient ones after a bounded streak.
            const transient = isTransientError(err);
            if (transient) {
              const streak = await this.deps.checkpoints.recordFailure(
                id,
                uid,
                this.deps.clock.now(),
              );
              if (streak < MAX_TRANSIENT_FAILURES) throw err; // checkpoint stays: retried next poll
            }
            await this.quarantine(raw, uid, transient ? 'transient_exhausted' : 'poison', err);
            stats.quarantined++;
          }
        }
        await this.deps.checkpoints.set(id, uidValidity, uid, this.deps.clock.now());
      }
      if (pending.length === 0 && !checkpoint) {
        // First run on an empty mailbox: remember UIDVALIDITY so a later change is detected.
        await this.deps.checkpoints.set(id, uidValidity, from - 1, this.deps.clock.now());
      }
      return stats;
    } finally {
      await session.close();
    }
  }

  private async quarantine(
    raw: Buffer,
    uid: number,
    reason: 'poison' | 'transient_exhausted',
    err: unknown,
  ): Promise<void> {
    // Card data never sits in the quarantine (kept 30 days for re-import): the raw message is
    // masked (headers, every part decoded and re-encoded, nested messages) before it is stored,
    // within a hard budget (a message over 8 MB or past 10 s is kept truncated, with a note).
    const masked = maskRawMessage(raw);
    const head = masked.raw.subarray(0, 64 * 1024).toString('latin1');
    const header = (name: string) =>
      new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(head)?.[1]?.trim().slice(0, 500) ?? null;
    const subject = header('subject');
    const reasonText = maskPaymentCards(
      err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    ).text;
    const error = masked.note ? `${reasonText} (${masked.note})` : reasonText;
    // Alertable: someone must look at quarantined mail (it is kept 30 days for re-import).
    this.log.error(
      { uid, reason, error: reasonText.slice(0, 300), copy: masked.note },
      'inbound message quarantined',
    );
    await this.deps.quarantine.add({
      source: 'imap',
      reason,
      mailbox: this.deps.connector.id,
      uid,
      messageId: header('message-id'),
      from: header('from'),
      subject: subject === null ? null : maskPaymentCards(subject).text,
      error,
      raw: masked.raw,
      now: this.deps.clock.now(),
    });
  }

  private async handle(raw: Buffer, oversized: boolean, size: number, stats: PollStats) {
    let email: InboundEmail;
    try {
      email = await parseMime(raw, 'imap', { headersOnly: oversized, omittedForSize: size });
    } catch (err) {
      stats.malformed++;
      throw err;
    }
    const tag = plusTagFor(email, this.deps.inboxAddress);
    const route = tag ? splitPlusTag(tag) : null;
    if (!route) {
      this.unrouted('no_plus_address', email, stats);
      return;
    }
    const outcome = await this.deps.channels.withAddressKey(route.addressKey, (channel) =>
      this.deps.pipeline.deliver(channel, email, { raw }),
    );
    if (!outcome) {
      this.unrouted('unknown_address_key', email, stats);
      return;
    }
    if (outcome.status === 'accepted') stats.accepted++;
    else if (outcome.status === 'duplicate') stats.duplicates++;
    else if (outcome.status === 'throttled') stats.quarantined++;
    else stats.ignored++;
  }

  /**
   * The inbox is shared by every tenant, so mail without a valid plus-address cannot be routed
   * safely (guessing would leak one tenant's mail to another): it creates no ticket and gets no
   * auto-reply (no backscatter to spoofed senders). It is counted and logged at warn so the
   * operator notices customers writing to the bare address (docs/DEPLOY.md, "Support address").
   * Only the sender's domain is logged, never the address or the subject.
   */
  private unrouted(reason: UnroutedReason, email: InboundEmail, stats: PollStats): void {
    stats.unrouted++;
    this.unroutedTotals[reason]++;
    const domain = email.from?.address.split('@')[1]?.toLowerCase().slice(0, 253) ?? null;
    this.log.warn(
      { reason, fromDomain: domain, unroutedTotals: { ...this.unroutedTotals } },
      'inbound mail not routed (no ticket created)',
    );
  }
}
