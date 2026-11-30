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
  /**
   * Base replies per day per owning account, across every workspace it owns (RH1). Scaled up by
   * reputation (account age, verified customers, bounces), see `accountReplyCap` (FC-M1).
   */
  replyPerAccountDay?: number;
  /**
   * Guaranteed reply floor (final check FC-M1): part of the reply slice only workspaces under
   * their own floor may draw from, so a few heavy senders cannot take every tenant's replies.
   */
  replyFloorPool?: number;
  /** Floor per established workspace (7+ days old) with verified customers. */
  replyFloorPerWorkspaceDay?: number;
  /** Floor per young workspace with verified customers. */
  replyYoungFloorPerWorkspaceDay?: number;
  /** Floor replies per account across its workspaces (more workspaces do not add floors). */
  replyFloorPerAccountDay?: number;
  /** Young-floor replies per account (FC2-L1: two young sybil accounts cannot fill the pool). */
  replyYoungFloorPerAccountDay?: number;
  /** Fair share: replies per workspace per day from the burst pool (beyond its floor). */
  replyBurstPerWorkspaceDay?: number;
  /** Young-pool replies per account per day (sybil accounts cannot empty the pool alone). */
  replyYoungPerAccountDay?: number;
  /** Account age needed for the established-workspace floor (aged sybils cost a month). */
  replyFloorMinAccountAgeDays?: number;
  /** Part of the floor pool for young workspaces' floors (young sybils cannot touch the rest). */
  replyYoungFloorPool?: number;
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
  perClass: {
    ticket_reply: { perRecipientHour: 20, perRecipientDay: 60 },
    // One survey per resolved ticket; a customer with many tickets gets a few at most.
    csat_request: { perRecipientHour: 2, perRecipientDay: 5 },
  },
  replyReserve: 150,
  replyPerWorkspaceDay: 100,
  replyYoungWorkspaceDay: 20,
  replyUnsolicitedPerWorkspaceDay: 10,
  replyPerUserDay: 150,
  replyYoungPoolDay: 40,
  replyPerAccountDay: 30,
  replyFloorPool: 100,
  replyFloorPerWorkspaceDay: 5,
  replyYoungFloorPerWorkspaceDay: 2,
  replyFloorPerAccountDay: 10,
  replyYoungFloorPerAccountDay: 4,
  replyBurstPerWorkspaceDay: 30,
  replyYoungPerAccountDay: 10,
  replyFloorMinAccountAgeDays: 30,
  replyYoungFloorPool: 20,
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
/**
 * Reputation of the sending workspace/account (FC-M1), computed by the caller: it scales the
 * per-account reply cap and decides the reply floor.
 */
export interface SenderReputation {
  /** The workspace is 7+ days old with a verified owner. */
  established: boolean;
  accountAgeDays: number;
  /** Customers who wrote in with authenticated mail in the last 30 days (floor eligibility). */
  verifiedCustomers30d: number;
  /**
   * Distinct domains of those customers, not counting the owner's own domain. The cap bonus
   * counts domains, not addresses: an attacker can mint addresses on one DKIM domain for free,
   * each extra domain costs a real setup (Phase 3 final check FC-M1).
   */
  verifiedDomains30d: number;
  /** Failed share of the workspace's outbound mail in the last 30 days (0..1). */
  bounceRate: number;
}

/** Replies per day an account may send from the burst pool, scaled by reputation (FC-M1). */
export function accountReplyCap(base: number, rep: SenderReputation | undefined): number {
  if (!rep) return base;
  let cap = rep.accountAgeDays >= 30 ? base + Math.min(30, 2 * rep.verifiedDomains30d) : base;
  if (rep.bounceRate > 0.05) cap = Math.max(5, Math.floor(cap / 2));
  return cap;
}

/** Sends an operator alert; the implementation rate-limits per key (observability/alerts.ts). */
export type OpsAlert = (key: string, subject: string, details: Record<string, unknown>) => void;

/** Operator pause of outbound mail (kill switch, FC-M1). */
export interface MailPauseCheck {
  /** True when mail of this kind for this workspace/account is paused. */
  isPaused(q: {
    workspaceId: string | undefined;
    accountId: string | undefined;
    accountMail: boolean;
  }): Promise<boolean>;
}

export class MailQuotaError extends MailDeliveryError {
  constructor(readonly quota: 'recipient' | 'budget' | 'paused') {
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
    private readonly pauses?: MailPauseCheck,
    /** Abuse/budget alerts that must reach a human (FC2-L2); rate limited by the receiver. */
    private readonly alert?: OpsAlert,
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
    /** Takes every counter or none (a partial group is refunded at once). */
    const takeGroup = async (items: readonly [string, number, number][]) => {
      const mark = taken.length;
      for (const [key, windowMs, limit] of items) {
        if (!(await take(key, windowMs, limit))) {
          const undo = taken.splice(mark);
          await Promise.all(undo.map((r) => this.store.refund(r.key, r.windowMs, now)));
          return false;
        }
      }
      return true;
    };
    const refundAll = () =>
      Promise.all(taken.map((r) => this.store.refund(r.key, r.windowMs, now))).catch(
        (err: unknown) => {
          this.logger.warn({ err }, 'mail quota refund failed');
        },
      );

    // Operator kill switch (FC-M1): checked before any counter is taken.
    if (
      this.pauses &&
      (await this.pauses.isPaused({
        workspaceId: message.workspaceId,
        accountId: message.accountId,
        accountMail: PRIORITY_TAGS.has(message.tag),
      }))
    ) {
      this.logger.warn(
        { mailTag: message.tag, workspaceId: message.workspaceId },
        'mail refused: outbound mail paused by an operator',
      );
      throw new MailQuotaError('paused');
    }
    const caps = this.limits.perClass?.[cls] ?? DEFAULT_MAIL_LIMITS.perClass?.[cls] ?? this.limits;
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
    // CSAT surveys (Phase 6) are conversation mail too: same slice and per-workspace caps.
    const isReply = message.tag === 'ticket_reply' || message.tag === 'csat_request';
    const nonPriority = this.limits.dailyBudget - this.limits.priorityReserve;
    const newAccountDay = Math.min(this.limits.newAccountVerifyDay ?? 0, nonPriority);
    const shared = Math.max(0, nonPriority - newAccountDay);
    const noticeBudget = Math.max(0, shared - (this.limits.replyReserve ?? 0));
    // FC-M1: the reply reserve holds a floor pool (replies only, per-workspace floors) and the
    // rest of `shared` is the burst pool, fair-shared by replies and notices.
    const floorPool = Math.min(this.limits.replyFloorPool ?? 0, this.limits.replyReserve ?? 0);
    const burstPool = Math.max(0, shared - floorPool);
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
          (isReply
            ? await this.takeReplyCaps(message, take, takeGroup, shared, floorPool, burstPool)
            : (await take('mail:global:notice', DAY, noticeBudget)) &&
              (await take('mail:global:burst', DAY, burstPool)))) &&
      (await take('mail:global', DAY, this.limits.dailyBudget));
    if (!budgetOk) {
      await refundAll();
      // Alertable: the platform is at its daily outbound budget.
      this.logger.error(
        { mailTag: message.tag, budget },
        'mail refused: daily send budget exhausted',
      );
      // Page a human only when a shared pool is empty (a tenant at its own cap is normal).
      const exhausted =
        (await this.store.peek('mail:global', DAY, now)) >= this.limits.dailyBudget ||
        (!isPriority &&
          !isNewAccount &&
          (await this.store.peek('mail:global:burst', DAY, now)) >= burstPool);
      if (exhausted) {
        this.alert?.('mail:budget', 'Outbound mail: daily send budget exhausted', {
          mailTag: message.tag,
          workspaceId: message.workspaceId ?? null,
        });
      }
      throw new MailQuotaError('budget');
    }
    if (isReply && message.workspaceId) {
      const used = await this.store.peek(`mail:reply:ws:${message.workspaceId}`, DAY, now);
      if (used * 2 > shared) {
        // Alertable: one workspace is using more than half of the shared reply budget.
        this.logger.warn({ workspaceId: message.workspaceId, used }, 'workspace reply volume high');
        this.alert?.(
          `mail:volume:${message.workspaceId}`,
          'Outbound mail: one workspace is using more than half of the reply budget',
          { workspaceId: message.workspaceId, used },
        );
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
    takeGroup: (items: readonly [string, number, number][]) => Promise<boolean>,
    shared: number,
    floorPool: number,
    burstPool: number,
  ): Promise<boolean> {
    const l = this.limits;
    const ws = message.workspaceId;
    if (!ws) return take('mail:global:burst', DAY, burstPool);
    // Per-tenant caps that always apply (H2): workspace, unsolicited, sending member.
    const wsCap = message.workspaceYoung
      ? (l.replyYoungWorkspaceDay ?? shared)
      : (l.replyPerWorkspaceDay ?? shared);
    if (!(await take(`mail:reply:ws:${ws}`, DAY, wsCap))) return false;
    if (
      message.unsolicited &&
      !(await take(
        `mail:reply:unsolicited:ws:${ws}`,
        DAY,
        l.replyUnsolicitedPerWorkspaceDay ?? shared,
      ))
    ) {
      return false;
    }
    if (
      message.senderUserId &&
      !(await take(`mail:reply:user:${message.senderUserId}`, DAY, l.replyPerUserDay ?? shared))
    ) {
      return false;
    }
    // 1. Guaranteed floor (FC-M1): a workspace with verified customers draws its first few
    // replies of the day from the floor pool, which heavy senders' bursts never touch.
    const rep = message.reputation;
    const account = message.accountId;
    // Eligibility needs an account of 30+ days (new sybil accounts cannot reach the floor).
    if (
      floorPool > 0 &&
      account &&
      rep &&
      rep.verifiedCustomers30d > 0 &&
      (rep.accountAgeDays >= (l.replyFloorMinAccountAgeDays ?? 30) || !rep.established)
    ) {
      const youngPool = Math.min(l.replyYoungFloorPool ?? 0, floorPool);
      const floor = rep.established
        ? (l.replyFloorPerWorkspaceDay ?? 0)
        : (l.replyYoungFloorPerWorkspaceDay ?? 0);
      const pool: [string, number, number] = rep.established
        ? ['mail:reply:floorpool', DAY, floorPool - youngPool]
        : ['mail:reply:floorpool:young', DAY, youngPool];
      if (
        floor > 0 &&
        pool[2] > 0 &&
        (await takeGroup([
          [`mail:reply:floor:ws:${ws}`, DAY, floor],
          [
            `mail:reply:floor:acct:${account}`,
            DAY,
            rep.established
              ? (l.replyFloorPerAccountDay ?? floor)
              : (l.replyYoungFloorPerAccountDay ?? floor),
          ],
          pool,
        ]))
      ) {
        return true;
      }
    }
    // 2. Burst pool, fair-shared: per workspace, per account (reputation-scaled), young limits.
    const items: [string, number, number][] = [
      [`mail:reply:burst:ws:${ws}`, DAY, l.replyBurstPerWorkspaceDay ?? shared],
    ];
    if (account) {
      items.push([
        `mail:reply:account:${account}`,
        DAY,
        accountReplyCap(l.replyPerAccountDay ?? shared, rep),
      ]);
    }
    if (message.workspaceYoung) {
      items.push(['mail:reply:young', DAY, l.replyYoungPoolDay ?? shared]);
      if (account) {
        items.push([`mail:reply:young:acct:${account}`, DAY, l.replyYoungPerAccountDay ?? shared]);
      }
    }
    items.push(['mail:global:burst', DAY, burstPool]);
    return takeGroup(items);
  }
}
