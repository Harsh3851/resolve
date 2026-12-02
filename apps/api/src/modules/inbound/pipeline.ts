import type { Logger } from 'pino';
import type { Clock } from '../../infra/clock.js';
import type { QuarantineRecord } from '../../infra/mail/quarantine-store.js';
import { QUARANTINE_PAYLOAD_BYTES } from '../../infra/mongo/models/ticketing.js';
import type { InboundChannel } from '../channels/service.js';
import type { InboundOutcome, TicketsService } from '../tickets/service.js';
import { serialiseInbound, type InboundEmail } from './email.js';
import { classify, replyTokenIn } from './filters.js';
import { isSenderVerified } from './sender-auth.js';
import { maskPaymentCards } from '../../infra/privacy/card-mask.js';

export interface InboundPipelineDeps {
  tickets: TicketsService;
  /** Our own addresses (MAIL_FROM, the shared inbox), for loop detection. */
  ownAddresses: readonly string[];
  /** authserv-ids of our receiving MTA whose Authentication-Results are trusted (Gmail). */
  trustedAuthservIds: readonly string[];
  quarantine: { add(record: QuarantineRecord): Promise<void> };
  clock: Clock;
  logger: Logger;
}

/**
 * The one inbound pipeline shared by the IMAP poller and the provider webhooks (ARCHITECTURE
 * 7.1): loop/bounce/auto-reply filtering, sender authentication, then idempotent persistence,
 * threading and flood caps in the tickets service. Mail over a flood cap is quarantined with its
 * raw source for later import. Runs in the channel's tenant scope.
 */
export class InboundPipeline {
  constructor(private readonly deps: InboundPipelineDeps) {}

  async deliver(
    channel: InboundChannel,
    email: InboundEmail,
    opts: { raw?: Buffer | null; source?: 'imap' | 'webhook' } = {},
  ): Promise<InboundOutcome> {
    const log = this.deps.logger.child({
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      provider: email.provider,
    });
    const reason = classify(email, { ownAddresses: this.deps.ownAddresses });
    if (reason) {
      const status = await this.deps.tickets.recordIgnored(channel.workspaceId, email, reason);
      log.info({ reason, status }, 'inbound mail ignored');
      return { status };
    }
    const senderVerified = isSenderVerified(email, {
      trustedAuthservIds: this.deps.trustedAuthservIds,
    });
    const outcome = await this.deps.tickets.ingestInbound(
      channel.workspaceId,
      channel.id,
      email,
      replyTokenIn(email),
      senderVerified,
    );
    if (outcome.status === 'throttled') {
      log.warn({ cap: outcome.cap }, 'inbound mail over a flood cap; quarantined');
      await this.deps.quarantine.add({
        source: opts.source ?? (email.provider === 'imap' ? 'imap' : 'webhook'),
        reason: 'throttled',
        routedWorkspaceId: channel.workspaceId,
        channelId: channel.id,
        senderVerified,
        messageId: email.messageId,
        from: email.from?.address ?? null,
        subject: maskPaymentCards(email.subject).text,
        error: `flood cap: ${outcome.cap ?? 'unknown'}`,
        // The normalised mail (not the raw MIME) is what an admin release ingests (RM1, RH3).
        email: serialiseInbound(email, QUARANTINE_PAYLOAD_BYTES),
        ...(opts.raw ? { size: opts.raw.length } : {}),
        now: this.deps.clock.now(),
      });
      return outcome;
    }
    log.info(
      {
        status: outcome.status,
        ticketId: outcome.ticketId,
        created: outcome.created,
        senderVerified,
      },
      'inbound mail processed',
    );
    return outcome;
  }
}
