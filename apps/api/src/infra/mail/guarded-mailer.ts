import type { Logger } from 'pino';
import type { QuotaStore } from '../quota/quota-store.js';
import { sha256 } from '../security/tokens.js';
import { MailDeliveryError, type Mailer, type MailMessage, type MailTag } from './mailer.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

export interface MailLimits {
  /** Messages per recipient address per hour, across every sender and mail type. */
  perRecipientHour: number;
  perRecipientDay: number;
  /** Whole-platform daily send budget (kept below the provider quota; Gmail: ~500/day). */
  dailyBudget: number;
  /** Part of the daily budget only verification and reset mail may use. */
  priorityReserve: number;
}

export const DEFAULT_MAIL_LIMITS: MailLimits = {
  perRecipientHour: 3,
  perRecipientDay: 10,
  dailyBudget: 400,
  priorityReserve: 100,
};

/** Mail that keeps the account usable; invites and notices may not eat into its reserve. */
const PRIORITY_TAGS: ReadonlySet<MailTag> = new Set(['verify_email', 'reset_password']);

/** A send refused by a quota (nothing was sent). */
export class MailQuotaError extends MailDeliveryError {
  constructor(readonly quota: 'recipient' | 'budget') {
    super(new Error(`mail ${quota} quota exceeded`));
    this.name = 'MailQuotaError';
  }
}

/**
 * Wraps the transport with abuse controls (Phase 2 review H1): a per-recipient cap across all
 * mail types and senders, and a global daily budget with a reserve for verification and reset
 * mail, so invite floods can neither spam an address nor exhaust the provider quota. Counters
 * are durable and shared (QuotaStore). Checks peek before counting, so refused sends never
 * consume budget.
 */
export class GuardedMailer implements Mailer {
  constructor(
    private readonly inner: Mailer,
    private readonly store: QuotaStore,
    private readonly limits: MailLimits,
    private readonly logger: Logger,
  ) {}

  async send(message: MailMessage): Promise<void> {
    // Counter keys carry a hash, never the address itself.
    const rcpt = sha256(message.to.trim().normalize('NFC').toLowerCase()).toString('hex');
    const now = Date.now();
    const [hour, day, total] = await Promise.all([
      this.store.peek(`mail:rcpt:h:${rcpt}`, HOUR, now),
      this.store.peek(`mail:rcpt:d:${rcpt}`, DAY, now),
      this.store.peek('mail:global', DAY, now),
    ]);
    if (hour >= this.limits.perRecipientHour || day >= this.limits.perRecipientDay) {
      this.logger.warn({ mailTag: message.tag }, 'mail refused: per-recipient cap reached');
      throw new MailQuotaError('recipient');
    }
    const budget = PRIORITY_TAGS.has(message.tag)
      ? this.limits.dailyBudget
      : this.limits.dailyBudget - this.limits.priorityReserve;
    if (total >= budget) {
      // Alertable: the platform is at its daily outbound budget.
      this.logger.error(
        { mailTag: message.tag, sentToday: total, budget },
        'mail refused: daily send budget exhausted',
      );
      throw new MailQuotaError('budget');
    }
    await Promise.all([
      this.store.hit(`mail:rcpt:h:${rcpt}`, HOUR, now),
      this.store.hit(`mail:rcpt:d:${rcpt}`, DAY, now),
      this.store.hit('mail:global', DAY, now),
    ]);
    await this.inner.send(message);
  }
}
