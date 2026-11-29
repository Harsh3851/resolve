import type { Logger } from 'pino';
import type { InboundChannel } from '../channels/service.js';
import type { InboundOutcome, TicketsService } from '../tickets/service.js';
import type { InboundEmail } from './email.js';
import { classify, replyTokenIn } from './filters.js';

/**
 * The one inbound pipeline shared by the IMAP poller and the provider webhooks (ARCHITECTURE
 * 7.1): loop/bounce/auto-reply filtering, then idempotent persistence and threading in the
 * tickets service. Runs in the channel's tenant scope.
 */
export class InboundPipeline {
  constructor(
    private readonly tickets: TicketsService,
    private readonly ownAddresses: readonly string[],
    private readonly logger: Logger,
  ) {}

  async deliver(channel: InboundChannel, email: InboundEmail): Promise<InboundOutcome> {
    const reason = classify(email, { ownAddresses: this.ownAddresses });
    const log = this.logger.child({
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      provider: email.provider,
    });
    if (reason) {
      const status = await this.tickets.recordIgnored(channel.workspaceId, email, reason);
      log.info({ reason, status }, 'inbound mail ignored');
      return { status };
    }
    const outcome = await this.tickets.ingestInbound(
      channel.workspaceId,
      channel.id,
      email,
      replyTokenIn(email),
    );
    log.info(
      { status: outcome.status, ticketId: outcome.ticketId, created: outcome.created },
      'inbound mail processed',
    );
    return outcome;
  }
}
