import type { Logger } from 'pino';
import type { Clock } from '../../infra/clock.js';
import type { MailboxConnector } from '../../infra/mail/imap-client.js';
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
}

export interface PollStats {
  fetched: number;
  accepted: number;
  duplicates: number;
  ignored: number;
  unrouted: number;
  malformed: number;
  resynced: boolean;
  /** More messages are waiting than one poll handles. */
  more: boolean;
}

export interface ImapPollerDeps {
  connector: MailboxConnector;
  checkpoints: CheckpointStore;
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

export class ImapPoller {
  private readonly log: Logger;
  private readonly maxBytes: number;
  private readonly batch: number;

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
          await this.handle(raw, oversized, size, stats);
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

  private async handle(raw: Buffer, oversized: boolean, size: number, stats: PollStats) {
    let email: InboundEmail;
    try {
      email = await parseMime(raw, 'imap', { headersOnly: oversized, omittedForSize: size });
    } catch (err) {
      // A message that cannot be parsed must not block the mailbox: log and move on.
      stats.malformed++;
      this.log.warn({ err }, 'unparseable message skipped');
      return;
    }
    const tag = plusTagFor(email, this.deps.inboxAddress);
    const route = tag ? splitPlusTag(tag) : null;
    if (!route) {
      stats.unrouted++;
      this.log.info('message without a plus-address dropped');
      return;
    }
    const outcome = await this.deps.channels.withAddressKey(route.addressKey, (channel) =>
      this.deps.pipeline.deliver(channel, email),
    );
    if (!outcome) {
      stats.unrouted++;
      this.log.info('message for an unknown address key dropped');
      return;
    }
    if (outcome.status === 'accepted') stats.accepted++;
    else if (outcome.status === 'duplicate') stats.duplicates++;
    else stats.ignored++;
  }
}
