import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import nodemailer, { type SendMailOptions, type Transporter } from 'nodemailer';
import type { Logger } from 'pino';
import type { Config } from '../../config/config.js';
import { GmailApiMailer } from './gmail-api.js';
import type { SenderReputation } from './guarded-mailer.js';

export type MailTag =
  | 'verify_email'
  | 'reset_password'
  | 'invite'
  | 'account_exists'
  | 'security_notice'
  | 'ticket_reply'
  /** CSAT survey after a ticket is resolved (Phase 6): budgeted like a reply. */
  | 'csat_request';

/** Threading headers for conversation mail (RFC 5322 ids WITHOUT angle brackets). */
export interface MailThreading {
  messageId: string;
  inReplyTo?: string;
  references?: readonly string[];
  replyTo?: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  tag: MailTag;
  /** Workspace the mail is sent for (per-workspace send budgets). */
  workspaceId?: string;
  /** The workspace is in its first days (lower reply allowance, review H2). */
  workspaceYoung?: boolean;
  /** The recipient never wrote to the workspace (capped unsolicited allowance, review H2). */
  unsolicited?: boolean;
  /**
   * Member who wrote the reply, or the creator of the API key that sent it (per-member cap across
   * workspaces, review H2 / re-review RH1).
   */
  senderUserId?: string;
  /** Account owning the workspace (per-account cap across all its workspaces, RH1). */
  accountId?: string;
  /** Sender reputation: scales the account cap and grants the reply floor (FC-M1). */
  reputation?: SenderReputation;
  /**
   * Verification mail for an account created in the last 24 h (sign-up, or a resend for it):
   * budgeted in its own capped slice, never in the reset reserve (final check FC-M1).
   */
  newAccount?: boolean;
  /** Display name for the From header (the address always comes from MAIL_FROM). */
  fromName?: string;
  threading?: MailThreading;
}

/** Marker header on every outbound message: inbound mail carrying it is our own (loop). */
export const LOOP_HEADER = 'X-Resolve-Mailer';
export const LOOP_HEADER_VALUE = 'resolve';

/** `Name <addr>` / `addr` -> addr. */
export function addressOf(from: string): string {
  const match = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  return (match?.[1] ?? from).trim();
}

/** Formats a From header with a display name, quoting it per RFC 5322. */
export function formatFrom(from: string, name?: string): string {
  if (!name) return from;
  const safe = name
    .replace(/[\r\n"\\]/g, ' ')
    .trim()
    .slice(0, 100);
  return `"${safe}" <${addressOf(from)}>`;
}

const bracket = (id: string) => `<${id}>`;

/** Sends one message. Rejects on failure; callers decide how to surface it (never silent). */
export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export class MailDeliveryError extends Error {
  constructor(cause: unknown, message = 'mail delivery failed') {
    super(message, { cause });
    this.name = 'MailDeliveryError';
  }
}

/**
 * How a transport failure should be handled (HTTP mail APIs, ADR-0020):
 * - `permanent`: the provider refused this message (malformed, too large); retrying the same
 *   message cannot succeed, so the reply is dead-lettered at once.
 * - `transient`: network error, timeout or provider 5xx; retried with backoff.
 * - `quota`: the provider's rate or daily sending limit; the reply waits for the reset
 *   (`retryAfterMs` when the provider says when) without spending a delivery attempt.
 * - `auth`: credentials, scope or account setup are wrong (revoked refresh token, missing
 *   gmail.send scope). Not the message's fault: the reply waits, re-checked every 15 minutes
 *   without spending a delivery attempt, while an operator fixes the configuration (logged at
 *   error each time).
 *
 * `outcomeUnknown` marks a failure after the request may have reached the provider (timeout,
 * connection lost mid-request, provider 500): the mail may already be sent, so it is never
 * retried in-process or handed to a fallback transport; only the job queue's later attempt
 * resends it, with the same Message-ID.
 */
export type MailFailureKind = 'permanent' | 'transient' | 'quota' | 'auth';

export class MailTransportError extends MailDeliveryError {
  constructor(
    readonly kind: MailFailureKind,
    message: string,
    opts: {
      status?: number;
      retryAfterMs?: number;
      outcomeUnknown?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(opts.cause, message);
    this.name = 'MailTransportError';
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
    this.outcomeUnknown = opts.outcomeUnknown === true;
  }

  /** Provider HTTP status, when there was a response. */
  readonly status: number | undefined;
  /** Provider-advised wait before a retry, when known. */
  readonly retryAfterMs: number | undefined;
  /** The provider may have accepted the message (see MailFailureKind). */
  readonly outcomeUnknown: boolean;
}

/** True when retrying the same message can never succeed (dead-letter it at once). */
export function isPermanentMailFailure(err: unknown): boolean {
  return err instanceof MailTransportError && err.kind === 'permanent';
}

/**
 * The nodemailer message for one MailMessage. Shared by every transport (SMTP, Gmail API), so
 * From/Reply-To, the loop marker and the RFC 5322 threading headers are identical whichever
 * transport sends the mail.
 */
export function nodemailerMessage(from: string, message: MailMessage): SendMailOptions {
  const t = message.threading;
  return {
    from: formatFrom(from, message.fromName),
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
    headers: { [LOOP_HEADER]: LOOP_HEADER_VALUE },
    ...(t
      ? {
          messageId: bracket(t.messageId),
          ...(t.inReplyTo ? { inReplyTo: bracket(t.inReplyTo) } : {}),
          ...(t.references?.length ? { references: t.references.map(bracket) } : {}),
          ...(t.replyTo ? { replyTo: t.replyTo } : {}),
        }
      : {}),
  };
}

/**
 * Development/test transport: appends each message as one JSON line to a local outbox file
 * (tests read tokens from it). Rejected by config validation in production.
 */
export class OutboxMailer implements Mailer {
  readonly path: string;

  constructor(
    path: string,
    private readonly from: string,
    private readonly logger: Logger,
  ) {
    this.path = resolve(path);
  }

  async send(message: MailMessage): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const line = JSON.stringify({
        at: new Date().toISOString(),
        from: formatFrom(this.from, message.fromName),
        ...message,
      });
      await appendFile(this.path, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      throw new MailDeliveryError(err);
    }
    // Recipient and subject only: bodies carry single-use tokens and never reach logs.
    this.logger.info({ mailTag: message.tag, outbox: this.path }, 'mail written to outbox');
  }
}

/**
 * SMTP transport (local Mailpit, the compose stack, a self-hosted deployment, or Gmail SMTP with
 * an app password where outbound SMTP ports are open). Render's free plan blocks ports 25, 465
 * and 587, so production on Render uses the Gmail API transport (gmail-api.ts, ADR-0020).
 */
export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;

  constructor(
    cfg: Extract<Config['mail'], { transport: 'smtp' }>,
    private readonly logger: Logger,
  ) {
    this.transport = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      // Port 587: refuse to send credentials or mail without STARTTLS.
      requireTLS: !cfg.secure,
      ...(cfg.user && cfg.password ? { auth: { user: cfg.user, pass: cfg.password } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    this.from = cfg.from;
  }

  private readonly from: string;

  async send(message: MailMessage): Promise<void> {
    try {
      await this.transport.sendMail(nodemailerMessage(this.from, message));
    } catch (err) {
      throw new MailDeliveryError(err);
    }
    this.logger.info({ mailTag: message.tag }, 'mail sent');
  }
}

/**
 * Primary transport with an optional fallback (Gmail API or SMTP, then Brevo SMTP relay). A
 * message is handed to the fallback only when the primary certainly did not send it and the
 * failure is not the message's or the quota's: connect-phase network errors, 503/408, refused
 * credentials, or any SMTP error. It is NOT handed over when the primary refused the message
 * (`permanent`: dead letter), hit its sending limit (`quota`: the reply is deferred to the
 * reset) or may already have sent it (`outcomeUnknown`: a fallback copy would be a duplicate);
 * then the primary's error is rethrown unchanged. Both failing rejects with the primary's error,
 * so the caller's dead-letter and deferral policy applies to the primary's failure class.
 */
export class FailoverMailer implements Mailer {
  constructor(
    private readonly primary: Mailer,
    private readonly fallback: Mailer,
    private readonly logger: Logger,
  ) {}

  async send(message: MailMessage): Promise<void> {
    try {
      await this.primary.send(message);
    } catch (err) {
      if (
        err instanceof MailTransportError &&
        (err.kind === 'permanent' || err.kind === 'quota' || err.outcomeUnknown)
      ) {
        throw err;
      }
      this.logger.warn(
        { err, mailTag: message.tag },
        'primary mail transport failed; trying fallback',
      );
      try {
        await this.fallback.send(message);
      } catch (fallbackErr) {
        this.logger.warn(
          { err: fallbackErr, mailTag: message.tag },
          'fallback mail transport failed too',
        );
        throw err;
      }
    }
  }
}

export function createMailer(cfg: Config['mail'], logger: Logger): Mailer {
  if (cfg.transport === 'outbox') return new OutboxMailer(cfg.outboxPath, cfg.from, logger);
  const primary =
    cfg.transport === 'gmail_api'
      ? new GmailApiMailer({ from: cfg.from, ...cfg.gmail }, logger)
      : new SmtpMailer(cfg, logger);
  if (!cfg.fallback) return primary;
  const fallback = new SmtpMailer({ transport: 'smtp', from: cfg.from, ...cfg.fallback }, logger);
  return new FailoverMailer(primary, fallback, logger);
}
