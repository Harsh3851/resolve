import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';
import type { Logger } from 'pino';
import type { Config } from '../../config/config.js';

export type MailTag = 'verify_email' | 'reset_password' | 'invite' | 'account_exists';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  tag: MailTag;
}

/** Sends one message. Rejects on failure; callers decide how to surface it (never silent). */
export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export class MailDeliveryError extends Error {
  constructor(cause: unknown) {
    super('mail delivery failed', { cause });
    this.name = 'MailDeliveryError';
  }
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
      const line = JSON.stringify({ at: new Date().toISOString(), from: this.from, ...message });
      await appendFile(this.path, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      throw new MailDeliveryError(err);
    }
    // Recipient and subject only: bodies carry single-use tokens and never reach logs.
    this.logger.info({ mailTag: message.tag, outbox: this.path }, 'mail written to outbox');
  }
}

/** SMTP transport (Gmail SMTP with an app password in production). */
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
      await this.transport.sendMail({
        from: this.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
    } catch (err) {
      throw new MailDeliveryError(err);
    }
    this.logger.info({ mailTag: message.tag }, 'mail sent');
  }
}

export function createMailer(cfg: Config['mail'], logger: Logger): Mailer {
  return cfg.transport === 'smtp'
    ? new SmtpMailer(cfg, logger)
    : new OutboxMailer(cfg.outboxPath, cfg.from, logger);
}
