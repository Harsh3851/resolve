import type { InboundEmail } from './email.js';

/*
 * Mail that must never become a ticket (ARCHITECTURE 7.1): delivery reports (bounces),
 * automatic replies (out-of-office, autoresponders) and our own outbound mail coming back
 * (loops). Ignored mail still gets a receipt, so redeliveries stay idempotent.
 */

export type IgnoreReason = 'bounce' | 'auto_reply' | 'loop' | 'no_sender' | 'flood';

const BOUNCE_SENDERS = /^(mailer-daemon|postmaster|mail-daemon|bounces?)(\+[^@]*)?@/i;
const AUTO_PRECEDENCE = /^(bulk|junk|list|auto_reply|auto-reply)$/i;
const AUTO_SUBJECT =
  /^(auto(matic)?[ -]?(reply|response)|out of (the )?office|autoreply|automatische antwort|réponse automatique)\b/i;

export interface FilterContext {
  /** Addresses we send from or receive on (MAIL_FROM, the shared inbox), canonical. */
  ownAddresses: readonly string[];
}

/** Gmail ignores dots and everything after `+` in the local part; compare on that basis. */
export function mailboxKey(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 0) return address.toLowerCase();
  let local = address.slice(0, at).toLowerCase();
  const domain = address.slice(at + 1).toLowerCase();
  const plus = local.indexOf('+');
  if (plus >= 0) local = local.slice(0, plus);
  if (domain === 'gmail.com' || domain === 'googlemail.com') local = local.replace(/\./g, '');
  return `${local}@${domain === 'googlemail.com' ? 'gmail.com' : domain}`;
}

export function classify(email: InboundEmail, ctx: FilterContext): IgnoreReason | null {
  const h = email.headers;
  if (!email.from) return 'no_sender';
  // Loops: our own mail (marker header) or anything sent from one of our addresses.
  if (h.get('x-resolve-mailer')?.toLowerCase() === 'resolve') return 'loop';
  const own = new Set(ctx.ownAddresses.map(mailboxKey));
  if (own.has(mailboxKey(email.from.address))) return 'loop';
  // Bounces / delivery status notifications.
  const contentType = h.get('content-type') ?? '';
  if (
    BOUNCE_SENDERS.test(email.from.address) ||
    h.has('x-failed-recipients') ||
    /multipart\/report/i.test(contentType) ||
    /report-type\s*=\s*"?(delivery-status|disposition-notification)/i.test(contentType) ||
    h.get('return-path')?.trim() === '<>'
  ) {
    return 'bounce';
  }
  // Auto-replies (RFC 3834 and the common vendor headers).
  const autoSubmitted = h.get('auto-submitted');
  if (autoSubmitted && autoSubmitted.trim().toLowerCase() !== 'no') return 'auto_reply';
  if (h.has('x-autoreply') || h.has('x-autorespond') || h.has('x-autoresponse'))
    return 'auto_reply';
  const precedence = h.get('precedence') ?? h.get('x-precedence');
  if (precedence && AUTO_PRECEDENCE.test(precedence.trim())) return 'auto_reply';
  if (/^(oof|autoreply)$/i.test(h.get('x-ms-exchange-generated-message-source') ?? '')) {
    return 'auto_reply';
  }
  if (AUTO_SUBJECT.test(email.subject)) return 'auto_reply';
  return null;
}

/**
 * Finds the plus-address tag addressed to the shared inbox: `inbox+<tag>@domain`, looking at the
 * delivery headers first (Gmail adds Delivered-To with the exact plus-address, also for Bcc),
 * then To and Cc. Returns the raw tag (`<addressKey>` or `<addressKey>.<replyToken>`).
 */
export function plusTagFor(email: InboundEmail, inboxAddress: string): string | null {
  const inbox = mailboxKey(inboxAddress);
  const candidates = [
    ...email.deliveredTo,
    ...email.to.map((a) => a.address),
    ...email.cc.map((a) => a.address),
  ];
  for (const address of candidates) {
    const at = address.lastIndexOf('@');
    const local = address.slice(0, at);
    const plus = local.indexOf('+');
    if (at < 0 || plus < 0) continue;
    if (mailboxKey(address) !== inbox) continue;
    const tag = local.slice(plus + 1).toLowerCase();
    if (tag) return tag;
  }
  return null;
}

/** `acme-support.k3j4...` -> { addressKey: 'acme-support', replyToken: 'k3j4...' }. */
export function splitPlusTag(tag: string): { addressKey: string; replyToken: string | null } {
  const dot = tag.indexOf('.');
  if (dot < 0) return { addressKey: tag, replyToken: null };
  return { addressKey: tag.slice(0, dot), replyToken: tag.slice(dot + 1) || null };
}

/** Reply token in any recipient's plus-tag (webhook channels can carry one too). */
export function replyTokenIn(email: InboundEmail): string | null {
  for (const address of [...email.deliveredTo, ...email.to.map((a) => a.address)]) {
    const local = address.slice(0, address.lastIndexOf('@'));
    const plus = local.indexOf('+');
    if (plus < 0) continue;
    const token = splitPlusTag(local.slice(plus + 1).toLowerCase()).replyToken;
    if (token && /^[a-z0-9]{16,32}$/.test(token)) return token;
  }
  return null;
}

/** Builds `inbox+tag@domain` for the shared inbox. */
export function plusAddress(inboxAddress: string, tag: string): string {
  const at = inboxAddress.lastIndexOf('@');
  return `${inboxAddress.slice(0, at)}+${tag}@${inboxAddress.slice(at + 1)}`;
}
