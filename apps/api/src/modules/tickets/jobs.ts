import type { Logger } from 'pino';
import { PermanentJobError, type JobQueue } from '../../infra/jobs/queue.js';
import type { JobHandler } from '../../infra/jobs/runner.js';
import { isDuplicateKey } from '../../infra/mysql/transactions.js';
import { toWorkspaceId } from '../../infra/tenancy/context.js';
import type { Clock } from '../../infra/clock.js';
import { MailQuotaError } from '../../infra/mail/guarded-mailer.js';
import {
  isPermanentMailFailure,
  MailTransportError,
  type Mailer,
} from '../../infra/mail/mailer.js';
import { windowEnd } from '../../infra/quota/quota-store.js';
import type { AuditRecord, AuditService } from '../audit/service.js';
import type { ChannelsService } from '../channels/service.js';
import { plusAddress } from '../inbound/filters.js';
import { SLA_CHECK_JOB } from './sla-timers.js';
import { AUDIT_RECORD_JOB, MAIL_SEND_JOB, type TicketsService } from './service.js';

/*
 * Job handlers of the ticketing module. They run inside the job's tenant scope (runner.ts) and
 * must be idempotent: a lost lease or crash re-runs them.
 */

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function textToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

function requireWorkspace(workspaceId: string | null) {
  if (!workspaceId) throw new PermanentJobError('job has no workspace');
  return toWorkspaceId(workspaceId);
}

/**
 * Reply-To of mail about a ticket: the shared inbox plus-addressed with the channel key and the
 * ticket's reply token, so the customer's answer routes back to this ticket even when their
 * client drops In-Reply-To/References; else the channel's own provider address.
 */
export function replyToAddress(
  inboundAddress: string | null,
  channel: { addressKey: string; providerAddress: string | null } | null,
  replyToken: string,
): string | undefined {
  if (inboundAddress && channel) {
    return plusAddress(inboundAddress, `${channel.addressKey}.${replyToken}`);
  }
  return channel?.providerAddress ?? undefined;
}

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Longest provider-advised wait honoured as a deferral (Gmail's daily limit resets in < 24 h). */
const MAX_PROVIDER_DEFERRAL_MS = DAY;
/** Workspaces younger than this get the lower reply allowance (review H2). */
const YOUNG_WORKSPACE_MS = 7 * DAY;

export interface TicketJobDeps {
  tickets: TicketsService;
  queue: JobQueue;
  clock: Clock;
  channels: ChannelsService;
  audit: AuditService;
  mailer: Mailer;
  /** Shared IMAP inbox (plus-addressed Reply-To); null when not configured. */
  inboundAddress: string | null;
  logger: Logger;
}

/**
 * `mail.send`: delivers one outbound reply with RFC 5322 threading (Message-ID, In-Reply-To,
 * References) and a Reply-To plus-address carrying the ticket's reply token, so the customer's
 * answer threads back even if their client drops the headers. Failures are retried with
 * backoff; the final failure marks the message `failed` (dead letter, retryable from the API).
 * At-least-once: a crash after the hand-off, or a send whose outcome is unknown (timeout,
 * connection lost mid-request), resends with the same Message-ID; Gmail recipients see one
 * message, other mailboxes may show a duplicate.
 */
export function mailSendHandler(deps: TicketJobDeps): JobHandler {
  return async (job) => {
    const ws = requireWorkspace(job.workspaceId);
    const messageId = typeof job.payload['messageId'] === 'string' ? job.payload['messageId'] : '';
    const loaded = await deps.tickets.loadForDelivery(ws, messageId);
    if (!loaded?.message.email || !loaded.message.delivery) return; // deleted or not a reply
    if (loaded.message.delivery.status === 'sent') return;
    const { message, ticket } = loaded;
    const now = deps.clock.now();
    const young =
      loaded.workspaceCreatedAt !== null &&
      now.getTime() - loaded.workspaceCreatedAt.getTime() < YOUNG_WORKSPACE_MS;
    const email = message.email;
    if (!email) return;
    const channel = await deps.channels.replyChannel(ws, ticket.channelId);
    const replyTo = replyToAddress(deps.inboundAddress, channel, ticket.replyToken);
    const html = message.htmlSanitized ?? textToHtml(message.text);
    try {
      await deps.mailer.send({
        to: ticket.customer.email,
        subject: email.subject ?? `Re: ${ticket.subject}`,
        text: message.text,
        html,
        tag: 'ticket_reply',
        workspaceId: ws,
        workspaceYoung: young,
        unsolicited: !loaded.customerContacted,
        ...(loaded.senderUserId ? { senderUserId: loaded.senderUserId } : {}),
        ...(loaded.accountId ? { accountId: loaded.accountId } : {}),
        reputation: loaded.reputation,
        // Fixed pattern: tenant names never stand alone on platform mail (review L5).
        fromName: `${channel?.name ?? 'Support'} via Resolve`,
        threading: {
          messageId: email.messageId,
          ...(email.inReplyTo ? { inReplyTo: email.inReplyTo } : {}),
          references: email.references,
          ...(replyTo ? { replyTo } : {}),
        },
      });
    } catch (err) {
      // The provider's own sending limit with a known reset time (Gmail API 429 "Retry after"):
      // like our budget below, nothing was sent, so wait for it instead of burning attempts.
      const providerQuota =
        err instanceof MailTransportError &&
        err.kind === 'quota' &&
        err.retryAfterMs !== undefined &&
        err.retryAfterMs <= MAX_PROVIDER_DEFERRAL_MS
          ? err.retryAfterMs
          : undefined;
      if (err instanceof MailQuotaError || providerQuota !== undefined) {
        // A quota refusal is not a delivery failure (review M3): nothing was sent, so defer to
        // the quota window's end without consuming attempts; only real failures reach the DLQ.
        // An operator pause (FC-M1) is re-checked every 15 minutes; quotas at their window end.
        const quota = err instanceof MailQuotaError ? err.quota : 'provider';
        const runAt = new Date(
          (quota === 'paused'
            ? Date.now() + 15 * 60_000
            : quota === 'provider'
              ? Date.now() + (providerQuota ?? 0)
              : windowEnd(quota === 'recipient' ? HOUR : DAY, Date.now()).getTime()) +
            Math.floor(Math.random() * 5 * 60_000),
        );
        await deps.tickets.recordDelivery(ws, messageId, {
          status: 'queued',
          attempts: message.delivery?.attempts ?? 0,
          error: `waiting for mail budget (${quota}) until ${runAt.toISOString()}`,
        });
        await deps.queue.enqueue({
          type: MAIL_SEND_JOB,
          workspaceId: ws,
          payload: { messageId },
          runAt,
          idempotencyKey: `mail:${messageId}:deferred:${String(runAt.getTime())}`,
          maxAttempts: job.maxAttempts,
        });
        deps.logger.info(
          { workspaceId: ws, messageId, quota, runAt },
          'reply deferred until the mail budget resets',
        );
        return;
      }
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      // The provider refused this message itself (malformed, too large): retrying cannot
      // succeed, so it is dead-lettered now (still replayable from the API after a fix).
      const permanent = isPermanentMailFailure(err);
      await deps.tickets.recordDelivery(ws, messageId, {
        status: job.finalAttempt || permanent ? 'failed' : 'queued',
        attempts: job.attempt,
        error,
      });
      if (permanent) throw new PermanentJobError(error, { cause: err });
      throw err;
    }
    await deps.tickets.recordDelivery(ws, messageId, { status: 'sent', attempts: job.attempt });
  };
}

/** `sla.check`: records a breach when a deadline passes unmet (no-op if it no longer applies). */
export function slaCheckHandler(deps: TicketJobDeps): JobHandler {
  return async (job) => {
    const ws = requireWorkspace(job.workspaceId);
    const { ticketId, kind, dueAt } = job.payload;
    if (
      typeof ticketId !== 'string' ||
      (kind !== 'first_response' && kind !== 'resolution') ||
      typeof dueAt !== 'string'
    ) {
      throw new PermanentJobError('malformed sla.check payload');
    }
    const outcome = await deps.tickets.checkSlaBreach(ws, ticketId, kind, dueAt);
    // Claimed before its deadline (clock skew between instances): retry with backoff.
    if (outcome.recheckAt) throw new Error('sla deadline not reached yet');
  };
}

/**
 * `audit.record`: relays an audit entry for a Mongo-side change into the MySQL audit log. The
 * entry was enqueued in the same Mongo transaction as the change (outbox), and its id is fixed,
 * so a re-run hits the primary key and is skipped: exactly one row per change.
 */
export function auditRecordHandler(deps: TicketJobDeps): JobHandler {
  return async (job) => {
    requireWorkspace(job.workspaceId);
    const value: unknown = job.payload['entry'];
    const shape = (typeof value === 'object' && value !== null ? value : {}) as Record<
      string,
      unknown
    >;
    if (typeof shape['id'] !== 'string' || typeof shape['action'] !== 'string') {
      throw new PermanentJobError('malformed audit.record payload');
    }
    const { createdAt, ...entry } = shape as unknown as AuditRecord & { createdAt?: string };
    try {
      await deps.audit.record({ ...entry, ...(createdAt ? { at: new Date(createdAt) } : {}) });
    } catch (err) {
      if (isDuplicateKey(err)) return;
      throw err;
    }
  };
}

export const TICKET_JOB_TYPES = [MAIL_SEND_JOB, SLA_CHECK_JOB, AUDIT_RECORD_JOB] as const;
