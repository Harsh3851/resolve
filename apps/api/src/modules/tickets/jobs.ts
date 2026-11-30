import type { Logger } from 'pino';
import { PermanentJobError } from '../../infra/jobs/queue.js';
import type { JobHandler } from '../../infra/jobs/runner.js';
import { isDuplicateKey } from '../../infra/mysql/transactions.js';
import { toWorkspaceId } from '../../infra/tenancy/context.js';
import type { Mailer } from '../../infra/mail/mailer.js';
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

export interface TicketJobDeps {
  tickets: TicketsService;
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
 * At-least-once: a crash after the SMTP hand-off resends with the same Message-ID, which
 * receiving mailboxes (Gmail included) collapse.
 */
export function mailSendHandler(deps: TicketJobDeps): JobHandler {
  return async (job) => {
    const ws = requireWorkspace(job.workspaceId);
    const messageId = typeof job.payload['messageId'] === 'string' ? job.payload['messageId'] : '';
    const loaded = await deps.tickets.loadForDelivery(ws, messageId);
    if (!loaded?.message.email || !loaded.message.delivery) return; // deleted or not a reply
    if (loaded.message.delivery.status === 'sent') return;
    const { message, ticket } = loaded;
    const email = message.email;
    if (!email) return;
    const channel = await deps.channels.replyChannel(ws, ticket.channelId);
    const replyTo =
      deps.inboundAddress && channel
        ? plusAddress(deps.inboundAddress, `${channel.addressKey}.${ticket.replyToken}`)
        : (channel?.providerAddress ?? undefined);
    const html = message.htmlSanitized ?? textToHtml(message.text);
    try {
      await deps.mailer.send({
        to: ticket.customer.email,
        subject: email.subject ?? `Re: ${ticket.subject}`,
        text: message.text,
        html,
        tag: 'ticket_reply',
        workspaceId: ws,
        ...(channel ? { fromName: channel.name } : {}),
        threading: {
          messageId: email.messageId,
          ...(email.inReplyTo ? { inReplyTo: email.inReplyTo } : {}),
          references: email.references,
          ...(replyTo ? { replyTo } : {}),
        },
      });
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      await deps.tickets.recordDelivery(ws, messageId, {
        status: job.finalAttempt ? 'failed' : 'queued',
        attempts: job.attempt,
        error,
      });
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
