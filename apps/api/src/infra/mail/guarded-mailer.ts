import type { Logger } from 'pino';
import type { QuotaStore } from '../quota/quota-store.js';
import { sha256 } from '../security/tokens.js';
import { MailDeliveryError, type Mailer, type MailMessage, type MailTag } from './mailer.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

export interface MailLimits {
  /** Messages per recipient address per hour, per mail class (see MAIL_CLASS). */
  perRecipientHour: number;
  perRecipientDay: number;
  /** Platform-wide daily send budget (kept below the provider quota; Gmail: ~500/day). */
  dailyBudget: number;
  /** Part of the daily budget only verification and reset mail may use. */
  priorityReserve: number;
  /**
   * Per-recipient caps for specific mail classes, replacing the two above for that class. Ticket
   * replies (Phase 3) are a conversation, not account mail: a thread can have many replies.
   */
  perClass?: Readonly<Record<string, { perRecipientHour: number; perRecipientDay: number }>>;
  /**
   * Part of the daily budget only customer replies (`ticket_reply`) may use: invites and notices
   * can never consume it, so invite volume cannot starve the product's core mail.
   */
  replyReserve?: number;
  /** Customer replies per workspace per day (one tenant cannot drain the reply slice). */
  replyPerWorkspaceDay?: number;
  /** Replies per workspace per day while the workspace is young (first 7 days), review H2. */
  replyYoungWorkspaceDay?: number;
  /** Replies per workspace per day to customers who never wrote in (agent/API tickets), H2. */
  replyUnsolicitedPerWorkspaceDay?: number;
  /** Replies per sending member per day, across all their workspaces, H2. */
  replyPerUserDay?: number;
  /**
   * Replies per day from ALL young workspaces together (re-review RH1): sybil workspaces share
   * one small pool instead of multiplying `replyYoungWorkspaceDay`.
   */
  replyYoungPoolDay?: number;
  /** Replies per day per owning account, across every workspace that account owns (RH1). */
  replyPerAccountDay?: number;
  /**
   * Platform-wide caps on verification mail for NEW accounts (FC-M1). That mail is outside the
   * priority reserve, so throwaway sign-ups can never stop password resets of existing accounts.
   */
  newAccountVerifyHour?: number;
  newAccountVerifyDay?: number;
}

export const DEFAULT_MAIL_LIMITS: MailLimits = {
  perRecipientHour: 3,
  perRecipientDay: 10,
  dailyBudget: 400,
  priorityReserve: 100,
  perClass: { ticket_reply: { perRecipientHour: 20, perRecipientDay: 60 } },
  replyReserve: 150,
  replyPerWorkspaceDay: 100,
  replyYoungWorkspaceDay: 20,
  replyUnsolicitedPerWorkspaceDay: 10,
  replyPerUserDay: 150,
  replyYoungPoolDay: 40,
  replyPerAccountDay: 100,
  newAccountVerifyHour: 30,
  newAccountVerifyDay: 100,
};

/**
 * Per-recipient buckets are separate per class, so mail a third party can trigger (sign-up
 * "account exists" notices, invites) can never use up the capacity of the recipient's own
 * recovery mail (re-review RM1). Reset mail has its own bucket: anyone may request it, but every
 * reset mail carries a valid link for the address owner, so it cannot block recovery.
 */
const MAIL_CLASS: Readonly<Partial<Record<MailTag, 'reset' | 'verify' | 'notice'>>> = {
  reset_password: 'reset',
  verify_email: 'verify',
  invite: 'notice',
  account_exists: 'notice',
  security_notice: 'notice',
};
/** Mail that keeps the account usable; invites and notices may not eat into its reserve. */
const PRIORITY_TAGS: ReadonlySet<MailTag> = new Set(['verify_email', 'reset_password']);
/** At most one "account exists" notice per address per day. */
const ACCOUNT_EXISTS_PER_DAY = 1;

/** A send refused by a quota (nothing was sent). */
export class MailQuotaError extends MailDeliveryError {
  constructor(readonly quota: 'recipient' | 'budget') {
    super(new Error(`mail ${quota} quota exceeded`));
    this.name = 'MailQuotaError';
  }
}

interface Reservation {
  key: string;
  windowMs: number;
}

/**
 * Wraps the transport with abuse controls (review H1, re-review RH2/RM1): per-recipient caps per
 * mail class, one "account exists" notice per address per day, and a global daily budget with a
 * reserve for verification and reset mail. Every cap is an atomic reserve-then-send on the
 * durable QuotaStore, so concurrent bursts cannot exceed it; units are refunded when a later
 * cap refuses or the transport fails.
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
    // Tags without a class (added by later phases) get a bucket of their own.
    const cls: string = MAIL_CLASS[message.tag] ?? message.tag;
    const now = Date.now();
    const taken: Reservation[] = [];
    const take = async (key: string, windowMs: number, limit: number) => {
      const ok = await this.store.reserve(key, windowMs, limit, now);
      if (ok) taken.push({ key, windowMs });
      return ok;
    };
    const refundAll = () =>
      Promise.all(taken.map((r) => this.store.refund(r.key, r.windowMs, now))).catch(
        (err: unknown) => {
          this.logger.warn({ err }, 'mail quota refund failed');
        },
      );

    const caps = this.limits.perClass?.[cls] ?? this.limits;
    const recipientOk =
      (message.tag !== 'account_exists' ||
        (await take(`mail:exists:d:${rcpt}`, DAY, ACCOUNT_EXISTS_PER_DAY))) &&
      (await take(`mail:${cls}:h:${rcpt}`, HOUR, caps.perRecipientHour)) &&
      (await take(`mail:${cls}:d:${rcpt}`, DAY, caps.perRecipientDay));
    if (!recipientOk) {
      await refundAll();
      this.logger.warn({ mailTag: message.tag }, 'mail refused: per-recipient cap reached');
      throw new MailQuotaError('recipient');
    }
    // Hard partitions of the daily budget (re-review RH1), each with its own counter:
    // - priority (verify/reset of existing accounts) may use the whole budget;
    // - verification of NEW accounts has its own hourly/daily slice (FC-M1) that no other mail
    //   counts against;
    // - replies and notices share what is left (`shared`); inside it, replies own `replyReserve`,
    //   so notices are capped at shared - replyReserve.
    // Replies can therefore never consume the new-account slice or the priority reserve.
    const isNewAccount = message.newAccount === true;
    const isPriority = PRIORITY_TAGS.has(message.tag) && !isNewAccount;
    const isReply = message.tag === 'ticket_reply';
    const nonPriority = this.limits.dailyBudget - this.limits.priorityReserve;
    const newAccountDay = Math.min(this.limits.newAccountVerifyDay ?? 0, nonPriority);
    const shared = Math.max(0, nonPriority - newAccountDay);
    const noticeBudget = Math.max(0, shared - (this.limits.replyReserve ?? 0));
    const budget = isPriority
      ? this.limits.dailyBudget
      : isNewAccount
        ? newAccountDay
        : isReply
          ? shared
          : noticeBudget;
    const budgetOk =
      (isNewAccount
        ? (await take('mail:newacct:h', HOUR, this.limits.newAccountVerifyHour ?? nonPriority)) &&
          (await take('mail:newacct:d', DAY, this.limits.newAccountVerifyDay ?? nonPriority))
        : isPriority ||
          ((isReply
            ? await this.takeReplyCaps(message, take, shared)
            : await take('mail:global:notice', DAY, noticeBudget)) &&
            (await take('mail:global:shared', DAY, shared)))) &&
      (await take('mail:global', DAY, this.limits.dailyBudget));
    if (!budgetOk) {
      await refundAll();
      // Alertable: the platform is at its daily outbound budget.
      this.logger.error(
        { mailTag: message.tag, budget },
        'mail refused: daily send budget exhausted',
      );
      throw new MailQuotaError('budget');
    }
    if (isReply && message.workspaceId) {
      const used = await this.store.peek(`mail:reply:ws:${message.workspaceId}`, DAY, now);
      if (used * 2 > shared) {
        // Alertable: one workspace is using more than half of the shared reply budget.
        this.logger.warn({ workspaceId: message.workspaceId, used }, 'workspace reply volume high');
      }
    }
    try {
      await this.inner.send(message);
    } catch (err) {
      await refundAll(); // nothing went out
      throw err;
    }
  }

  /** Per-workspace (lower while young), unsolicited and per-member reply caps (review H2). */
  private async takeReplyCaps(
    message: MailMessage,
    take: (key: string, windowMs: number, limit: number) => Promise<boolean>,
    nonPriority: number,
  ): Promise<boolean> {
    const ws = message.workspaceId;
    if (!ws) return true;
    const wsCap = message.workspaceYoung
      ? (this.limits.replyYoungWorkspaceDay ?? nonPriority)
      : (this.limits.replyPerWorkspaceDay ?? nonPriority);
    if (!(await take(`mail:reply:ws:${ws}`, DAY, wsCap))) return false;
    if (
      message.workspaceYoung &&
      !(await take('mail:reply:young', DAY, this.limits.replyYoungPoolDay ?? nonPriority))
    ) {
      return false;
    }
    if (
      message.accountId &&
      !(await take(
        `mail:reply:account:${message.accountId}`,
        DAY,
        this.limits.replyPerAccountDay ?? nonPriority,
      ))
    ) {
      return false;
    }
    if (
      message.unsolicited &&
      !(await take(
        `mail:reply:unsolicited:ws:${ws}`,
        DAY,
        this.limits.replyUnsolicitedPerWorkspaceDay ?? nonPriority,
      ))
    ) {
      return false;
    }
    if (
      message.senderUserId &&
      !(await take(
        `mail:reply:user:${message.senderUserId}`,
        DAY,
        this.limits.replyPerUserDay ?? nonPriority,
      ))
    ) {
      return false;
    }
    return true;
  }
}
